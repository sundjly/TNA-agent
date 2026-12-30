// Package tunnel 是端到端加密隧道的客户端：桌面应用经它访问另一台电脑上的 TNA。
//
// 线上格式由 web/tna/tunnel.js 定，文字说明在 docs/tna/relay.md；这里只是同一份协议的 Go 写法，
// 改协议要两边一起改，bridge_test.go 拿真的服务端和中转对着它测。
//
// 配对链接里带一把 32 字节的钥匙：前 16 字节是口令（从不上线），后 16 字节是电脑公钥的指纹。
// 握手时双方各出一把临时 P-256 公钥；电脑的长期公钥加密后送来，这边核对指纹。会话密钥由
// 临时×临时、临时×长期两次密钥交换和口令一起推出。每个方向一个从 0 数起的计数器当 AES-256-GCM 的随机数。
package tunnel

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	protocol = "tna-tunnel/1"
	version  = 1
	point    = 65
	tag      = 16

	frameReady   = 0
	frameRequest = 1
	frameBody    = 2
	frameEnd     = 3
	frameCancel  = 4
	frameHead    = 5
	frameAck     = 6

	chunk = 64 * 1024
	// 一个请求的响应最多有这么多字节没被确认
	window   = 1024 * 1024
	ackEvery = window / 4
	// 守规矩的对面最多让一个窗口的数据在路上；留四倍的余量
	heldMax = 4 * window

	handshakeTimeout = 10 * time.Second
	pingEvery        = 25 * time.Second
	idleAfter        = 30 * time.Second
)

// Error 是隧道自己的失败：地址不对、握手不成、连接断了。Reason 和网页那份用的是同一组词。
type Error struct{ Reason string }

func (e *Error) Error() string { return "tunnel: " + e.Reason }

var addressPattern = regexp.MustCompile(`^(relay|e2e):(https?://[^/#?@\s]+)#([A-Za-z0-9_-]{43})(/.*)?$`)

// Address 是隧道的地址：`relay:https://中转#钥匙`（经中转）或 `e2e:http://电脑#钥匙`（直连），后面可以跟路径。
type Address struct{ Via, Origin, Key, Path string }

// Base 是不带路径的写法，同一个 Base 共用一条隧道。
func (a Address) Base() string { return a.Via + ":" + a.Origin + "#" + a.Key }

// ParseAddress 认不出来时 ok 为假。
func ParseAddress(text string) (Address, bool) {
	m := addressPattern.FindStringSubmatch(text)
	if m == nil {
		return Address{}, false
	}
	return Address{Via: m[1], Origin: m[2], Key: m[3], Path: m[4]}, true
}

func digest(parts ...[]byte) []byte {
	h := sha256.New()
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

// route 是在中转上找到这台电脑用的编号，由钥匙单向推出。
func route(secret []byte) string {
	return base64.RawURLEncoding.EncodeToString(digest([]byte(protocol+" route\x00"), secret))
}

func socketURL(a Address, secret []byte) string {
	u := "ws" + strings.TrimPrefix(a.Origin, "http")
	if a.Via == "relay" {
		u += "/c/" + route(secret)
	}
	return u + "/tunnel"
}

func aead(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func nonce(n uint64) []byte {
	iv := make([]byte, 12)
	binary.BigEndian.PutUint64(iv[4:], n)
	return iv
}

// Request 是经隧道发出去的一个请求；Body 只收现成的字节。
type Request struct {
	Method string
	Header map[string]string
	Body   []byte
}

// Response 的 Body 是原样的字节流，压缩过的不解。用完要 Close。
type Response struct {
	Status int
	Header http.Header
	Body   io.ReadCloser
}

type head struct {
	res *Response
	err error
}

type stream struct {
	head chan head
	body *incoming
	// headed 只在读帧的那个协程里看和改
	headed bool
}

type line struct {
	ws      *wsConn
	out, in cipher.AEAD

	wmu  sync.Mutex
	sent uint64

	mu      sync.Mutex
	streams map[uint32]*stream
	next    uint32
	closed  bool
	idle    *time.Timer
	heard   atomic.Int64
	done    chan struct{}
	onclose func()
}

func open(ctx context.Context, address string) (*line, error) {
	target, ok := ParseAddress(address)
	if !ok {
		return nil, &Error{"address"}
	}
	secret, err := base64.RawURLEncoding.DecodeString(target.Key)
	if err != nil || len(secret) != 32 {
		return nil, &Error{"address"}
	}
	psk := secret[:16]
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	mine, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	ws, err := dialWS(ctx, socketURL(target, secret))
	if err != nil {
		if ctx.Err() != nil {
			return nil, &Error{"timeout"}
		}
		return nil, &Error{"network"}
	}
	// 握手卡住时靠它掐断读
	stop := context.AfterFunc(ctx, ws.close)
	fail := func(reason string) (*line, error) {
		ws.close()
		if ctx.Err() != nil {
			reason = "timeout"
		}
		return nil, &Error{reason}
	}
	binaryMessage := func() ([]byte, error) {
		for {
			op, data, err := ws.read()
			if err != nil {
				return nil, err
			}
			if op == opBinary {
				return data, nil
			}
		}
	}
	hello := append([]byte{version}, mine.PublicKey().Bytes()...)
	if err := ws.write(opBinary, hello); err != nil {
		return fail("network")
	}
	data, err := binaryMessage()
	if err != nil {
		return fail("closed")
	}
	if len(data) != 1+point+point+tag || data[0] != version {
		return fail("hello")
	}
	theirs, sealed := data[1:1+point], data[1+point:]
	theirKey, err := ecdh.P256().NewPublicKey(theirs)
	if err != nil {
		return fail("hello")
	}
	h1 := digest([]byte(protocol), hello, theirs)
	ee, err := mine.ECDH(theirKey)
	if err != nil {
		return fail("hello")
	}
	helloKey, err := hkdf.Key(sha256.New, ee, psk, string(append([]byte(protocol+" hello\x00"), h1...)), 32)
	if err != nil {
		return fail("hello")
	}
	helloCipher, err := aead(helloKey)
	if err != nil {
		return fail("hello")
	}
	pub, err := helloCipher.Open(nil, nonce(0), sealed, nil)
	if err != nil {
		return fail("hello")
	}
	// 指纹对不上就不是配对的那台电脑
	if subtle.ConstantTimeCompare(digest(pub)[:16], secret[16:]) != 1 {
		return fail("identity")
	}
	longKey, err := ecdh.P256().NewPublicKey(pub)
	if err != nil {
		return fail("identity")
	}
	es, err := mine.ECDH(longKey)
	if err != nil {
		return fail("identity")
	}
	raw, err := hkdf.Key(sha256.New, append(append([]byte{}, ee...), es...), psk, string(append([]byte(protocol+" keys\x00"), digest(h1, sealed)...)), 64)
	if err != nil {
		return fail("hello")
	}
	out, err := aead(raw[:32])
	if err != nil {
		return fail("hello")
	}
	in, err := aead(raw[32:])
	if err != nil {
		return fail("hello")
	}
	l := &line{ws: ws, out: out, in: in, streams: map[uint32]*stream{}, next: 1, done: make(chan struct{})}
	first, err := binaryMessage()
	if err != nil {
		return fail("closed")
	}
	plain, err := in.Open(nil, nonce(0), first, nil)
	if err != nil || len(plain) < 5 || plain[0] != frameReady {
		return fail("ready")
	}
	if !stop() {
		return fail("timeout")
	}
	l.heard.Store(time.Now().UnixNano())
	l.idle = time.AfterFunc(idleAfter, l.idled)
	go l.read(1)
	go l.ping()
	return l, nil
}

// registered 只给测试用：请求刚登记上的那一刻叫它，好把「这时正好挂断」排出来。
var registered func(*line)

// idled：空闲够久了就挂断。定时器响的同时来了新请求的话不挂：有请求在就不算空闲。
func (l *line) idled() { l.shut("idle", true) }

// read 一帧接一帧地解：计数器对不上（重放、丢失、换序）下一帧就解不开，连接随即断开。
func (l *line) read(received uint64) {
	for {
		op, data, err := l.ws.read()
		if err != nil {
			l.close("closed")
			return
		}
		l.heard.Store(time.Now().UnixNano())
		if op != opBinary {
			continue
		}
		plain, err := l.in.Open(nil, nonce(received), data, nil)
		received++
		if err != nil || len(plain) < 5 {
			l.close("frame")
			return
		}
		l.receive(plain[0], binary.BigEndian.Uint32(plain[1:5]), plain[5:])
	}
}

// ping 由中转自己回答，不惊动电脑；两次没动静就当断了，换网时系统常常不报。
func (l *line) ping() {
	ticker := time.NewTicker(pingEvery)
	defer ticker.Stop()
	for {
		select {
		case <-l.done:
			return
		case <-ticker.C:
			if time.Since(time.Unix(0, l.heard.Load())) > pingEvery*5/2 {
				l.close("silent")
				return
			}
			_ = l.ws.write(opText, []byte("ping"))
		}
	}
}

// write 按调用顺序加密并发出：计数器和发送在同一把锁里。
func (l *line) write(kind byte, id uint32, payload []byte) {
	plain := make([]byte, 5+len(payload))
	plain[0] = kind
	binary.BigEndian.PutUint32(plain[1:5], id)
	copy(plain[5:], payload)
	l.wmu.Lock()
	defer l.wmu.Unlock()
	sealed := l.out.Seal(nil, nonce(l.sent), plain, nil)
	l.sent++
	if err := l.ws.write(opBinary, sealed); err != nil {
		go l.close("closed")
	}
}

func (l *line) receive(kind byte, id uint32, payload []byte) {
	l.mu.Lock()
	s := l.streams[id]
	l.mu.Unlock()
	if s == nil {
		return
	}
	switch kind {
	case frameHead:
		var h struct {
			Status  int            `json:"status"`
			Headers map[string]any `json:"headers"`
		}
		// 状态码的范围和浏览器的 Response 一样：别的数会让转发那头出错
		if err := json.Unmarshal(payload, &h); err != nil || s.headed || h.Status < 200 || h.Status > 599 {
			l.close("frame")
			return
		}
		s.headed = true
		header := http.Header{}
		for name, value := range h.Headers {
			switch v := value.(type) {
			case string:
				header.Add(name, v)
			case []any:
				// set-cookie 可能有好几条
				for _, item := range v {
					if text, ok := item.(string); ok {
						header.Add(name, text)
					}
				}
			case float64:
				header.Add(name, strconv.FormatFloat(v, 'f', -1, 64))
			}
		}
		select {
		case s.head <- head{res: &Response{Status: h.Status, Header: header, Body: s.body}}:
		default:
		}
	case frameBody:
		// 对面该等确认才接着发；攒下的远超一个窗口就是不守规矩，不能由着它占内存
		if !s.headed || !s.body.push(payload) {
			l.close("frame")
		}
	case frameEnd:
		// 响应头还没到就结束：等的人要有个交代
		if !s.headed {
			s.fail(&Error{"frame"})
		} else {
			s.body.end(nil)
		}
		l.finish(id)
	case frameCancel:
		err := &Error{"cancelled"}
		s.fail(err)
		l.finish(id)
	}
}

func (s *stream) fail(err error) {
	select {
	case s.head <- head{err: err}:
	default:
	}
	s.body.end(err)
}

// finish 之后没有在用的请求了，过一会儿就挂断。
func (l *line) finish(id uint32) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.streams, id)
	if !l.closed && len(l.streams) == 0 {
		l.idle.Reset(idleAfter)
	}
}

func (l *line) fetch(ctx context.Context, path string, req Request) (*Response, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	headers := map[string]string{}
	for name, value := range req.Header {
		headers[strings.ToLower(name)] = value
	}
	if req.Body != nil || (method != http.MethodGet && method != http.MethodHead) {
		headers["content-length"] = strconv.Itoa(len(req.Body))
	}
	opening, err := json.Marshal(struct {
		Method  string            `json:"method"`
		Path    string            `json:"path"`
		Headers map[string]string `json:"headers"`
	}{method, path, headers})
	if err != nil {
		return nil, err
	}
	// 先把收响应的一头备齐再登记：一登记，别的协程（挂断、读帧）就可能来碰它
	s := &stream{head: make(chan head, 1)}
	var id uint32
	stop := func(err error) {
		l.mu.Lock()
		_, live := l.streams[id]
		l.mu.Unlock()
		if !live {
			return
		}
		l.write(frameCancel, id, nil)
		s.fail(err)
		l.finish(id)
	}
	// 读得慢时对面跟着慢下来：读走多少才确认多少
	unacked := 0
	s.body = &incoming{
		cancel: func() { stop(&Error{"cancelled"}) },
		taken: func(n int) {
			if unacked += n; unacked >= ackEvery {
				count := make([]byte, 4)
				binary.BigEndian.PutUint32(count, uint32(unacked))
				unacked = 0
				l.write(frameAck, id, count)
			}
		},
	}
	s.body.cond = sync.NewCond(&s.body.mu)
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, &Error{"closed"}
	}
	id = l.next
	l.next++
	l.streams[id] = s
	l.idle.Stop()
	l.mu.Unlock()
	if registered != nil {
		registered(l)
	}
	// 请求方走了（窗口关了、换了页面）就告诉对面别再发
	release := context.AfterFunc(ctx, func() { stop(ctx.Err()) })
	s.body.release = func() { release() }

	l.write(frameRequest, id, opening)
	for at := 0; at < len(req.Body); at += chunk {
		l.write(frameBody, id, req.Body[at:min(at+chunk, len(req.Body))])
	}
	l.write(frameEnd, id, nil)

	got := <-s.head
	if got.err != nil {
		release()
		return nil, got.err
	}
	return got.res, nil
}

func (l *line) close(reason string) { l.shut(reason, false) }

// shut 挂断。ifIdle：只在没有请求时才挂；看有没有请求和挂断在同一把锁里，
// 不然「看过了没有」和「挂」之间登记进来的请求会被当成空闲一起断掉。
func (l *line) shut(reason string, ifIdle bool) {
	l.mu.Lock()
	if l.closed || (ifIdle && len(l.streams) > 0) {
		l.mu.Unlock()
		return
	}
	l.closed = true
	l.idle.Stop()
	streams := l.streams
	l.streams = map[uint32]*stream{}
	onclose := l.onclose
	l.mu.Unlock()
	close(l.done)
	for _, s := range streams {
		s.fail(&Error{reason})
	}
	l.ws.close()
	if onclose != nil {
		onclose()
	}
}

// incoming 是一条响应体：到了就放着，读的人来取。
type incoming struct {
	mu      sync.Mutex
	cond    *sync.Cond
	chunks  [][]byte
	held    int
	ended   bool
	err     error
	taken   func(n int)
	cancel  func()
	release func()
}

// push 放进一块；攒下的超过上限返回 false。
func (b *incoming) push(data []byte) bool {
	b.mu.Lock()
	if !b.ended {
		b.chunks = append(b.chunks, data)
		b.held += len(data)
	}
	ok := b.held <= heldMax
	b.mu.Unlock()
	b.cond.Broadcast()
	return ok
}

func (b *incoming) end(err error) {
	b.mu.Lock()
	if !b.ended {
		b.ended, b.err = true, err
	}
	b.mu.Unlock()
	b.cond.Broadcast()
}

func (b *incoming) Read(p []byte) (int, error) {
	b.mu.Lock()
	for len(b.chunks) == 0 && !b.ended {
		b.cond.Wait()
	}
	if len(b.chunks) == 0 {
		err := b.err
		b.mu.Unlock()
		if err == nil {
			err = io.EOF
		}
		return 0, err
	}
	n := copy(p, b.chunks[0])
	b.held -= n
	if n == len(b.chunks[0]) {
		b.chunks = b.chunks[1:]
	} else {
		b.chunks[0] = b.chunks[0][n:]
	}
	b.mu.Unlock()
	b.taken(n)
	return n, nil
}

// Close 放弃还没读完的部分，并让对面停下。
func (b *incoming) Close() error {
	b.cancel()
	b.mu.Lock()
	b.chunks, b.held = nil, 0
	b.mu.Unlock()
	if b.release != nil {
		b.release()
	}
	return nil
}

type opening struct {
	ready chan struct{}
	line  *line
	err   error
}

// Client 按地址共用隧道，断了下一次请求再连。
type Client struct {
	mu   sync.Mutex
	open map[string]*opening
}

func NewClient() *Client { return &Client{open: map[string]*opening{}} }

func (c *Client) get(ctx context.Context, base string) (*line, error) {
	c.mu.Lock()
	known := c.open[base]
	if known == nil {
		known = &opening{ready: make(chan struct{})}
		c.open[base] = known
		forget := func() {
			c.mu.Lock()
			if c.open[base] == known {
				delete(c.open, base)
			}
			c.mu.Unlock()
		}
		go func(o *opening) {
			// 握手不跟着第一个请求的人走：别的请求也在等同一条
			o.line, o.err = open(context.Background(), base)
			if o.err != nil {
				forget()
			} else {
				o.line.mu.Lock()
				o.line.onclose = forget
				closed := o.line.closed
				o.line.mu.Unlock()
				if closed {
					forget()
				}
			}
			close(o.ready)
		}(known)
	}
	c.mu.Unlock()
	select {
	case <-known.ready:
		return known.line, known.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Fetch 收 `${地址}${路径}`，和 http 请求一样用。
func (c *Client) Fetch(ctx context.Context, url string, req Request) (*Response, error) {
	target, ok := ParseAddress(url)
	if !ok {
		return nil, &Error{"address"}
	}
	l, err := c.get(ctx, target.Base())
	if err != nil {
		return nil, err
	}
	path := target.Path
	if path == "" {
		path = "/"
	}
	return l.fetch(ctx, path, req)
}

// Close 挂断所有隧道；之后的请求会重新连。
func (c *Client) Close() {
	c.mu.Lock()
	all := c.open
	c.open = map[string]*opening{}
	c.mu.Unlock()
	for _, o := range all {
		go func(o *opening) {
			<-o.ready
			if o.line != nil {
				o.line.close("closed")
			}
		}(o)
	}
}

// IsCanceled 区分「请求方自己不要了」和真的失败。
func IsCanceled(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}
