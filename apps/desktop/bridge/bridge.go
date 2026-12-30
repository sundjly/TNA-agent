// Package bridge 是连别的电脑时的本机转发。窗口打开的是本机回环上的一个端口，这里把请求经加密隧道
// （../tunnel）转过去：能直连就直连，连不上走中转，网页那边不用知道。
// 这个端口不多给任何权限，登录还是靠那台电脑发的 cookie。
package bridge

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sundjly/perimeter-agent/apps/desktop/links"
	"github.com/sundjly/perimeter-agent/apps/desktop/tunnel"
)

const (
	maxBody = 32 << 20
	probe   = 6 * time.Second
	// 走着中转时隔一阵看看能不能换回直连
	recheck = 60 * time.Second
	// 直连比中转慢半拍也等一等
	grace = 600 * time.Millisecond
)

var hop = map[string]bool{"host": true, "origin": true, "referer": true, "connection": true, "keep-alive": true, "transfer-encoding": true, "content-length": true, "upgrade": true, "te": true, "trailer": true, "proxy-connection": true, "expect": true}

// Fetcher 是隧道那一头：*tunnel.Client 就是。
type Fetcher interface {
	Fetch(ctx context.Context, url string, req tunnel.Request) (*tunnel.Response, error)
	Close()
}

// FindPath 同时试所有地址，返回最好的那个通的；都不通返回空。
func FindPath(ctx context.Context, urls []string, fetch Fetcher) string {
	order := links.Preferred(urls)
	if len(order) == 0 {
		return ""
	}
	type result struct {
		url string
		ok  bool
	}
	results := make(chan result, len(order))
	for _, u := range order {
		go func() {
			ctx, cancel := context.WithTimeout(ctx, probe)
			defer cancel()
			res, err := fetch.Fetch(ctx, u+"/auth/config", tunnel.Request{})
			if err != nil {
				results <- result{u, false}
				return
			}
			res.Body.Close()
			results <- result{u, res.Status >= 200 && res.Status < 300}
		}()
	}
	up := map[string]bool{}
	best := func() string {
		for _, u := range order {
			if up[u] {
				return u
			}
		}
		return ""
	}
	var timer <-chan time.Time
	for {
		select {
		case r := <-results:
			up[r.url] = r.ok
			if len(up) == len(order) {
				return best()
			}
			// 排在前面的都试过了、不通，轮到的这个通：不用等后面的
			for _, u := range order {
				ok, known := up[u]
				if known && !ok {
					continue
				}
				if known {
					return u
				}
				break
			}
			if r.ok && timer == nil {
				timer = time.After(grace)
			}
		case <-timer:
			return best()
		}
	}
}

type finding struct {
	done chan struct{}
	path string
}

// Bridge 是一个窗口的转发：一个回环端口对一台电脑。
type Bridge struct {
	fetch Fetcher
	now   func() time.Time

	mu        sync.Mutex
	urls      []string
	path      string
	checkedAt time.Time
	finding   *finding
	listener  net.Listener
	server    *http.Server
}

func New(urls []string, fetch Fetcher) *Bridge {
	return &Bridge{urls: slices.Clone(urls), fetch: fetch, now: time.Now}
}

// Listen 尽量用上次的端口：网页存在浏览器里的东西跟着地址走。被占了就换一个。
func (b *Bridge) Listen(port int) (int, error) {
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil && port != 0 {
		listener, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		return 0, err
	}
	b.listener = listener
	b.server = &http.Server{Handler: http.HandlerFunc(b.serve), ReadHeaderTimeout: 30 * time.Second}
	go func() { _ = b.server.Serve(listener) }()
	return b.Port(), nil
}

func (b *Bridge) Port() int { return b.listener.Addr().(*net.TCPAddr).Port }

// Path 是正在走的地址。
func (b *Bridge) Path() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.path
}

// Update 在电脑多了或换了地址时叫。
func (b *Bridge) Update(urls []string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.urls = slices.Clone(urls)
	if !slices.Contains(urls, b.path) {
		b.path = ""
	}
}

// Reset 在换了网、刚从睡眠里醒来时叫：重新找一条。
func (b *Bridge) Reset() {
	b.mu.Lock()
	b.path = ""
	b.finding = nil
	b.mu.Unlock()
	b.fetch.Close()
}

func (b *Bridge) Close() {
	b.fetch.Close()
	if b.server != nil {
		_ = b.server.Close()
	}
}

func (b *Bridge) find() string {
	b.mu.Lock()
	f := b.finding
	if f == nil {
		f = &finding{done: make(chan struct{})}
		b.finding = f
		urls := slices.Clone(b.urls)
		go func() {
			path := FindPath(context.Background(), urls, b.fetch)
			b.mu.Lock()
			if b.finding != f {
				// 找的时候换了网：那是旧网络的结果，跟新的那次走
				b.mu.Unlock()
				f.path = b.find()
			} else {
				b.finding = nil
				b.path = path
				b.checkedAt = b.now()
				b.mu.Unlock()
				f.path = path
			}
			close(f.done)
		}()
	}
	b.mu.Unlock()
	<-f.done
	return f.path
}

func (b *Bridge) choose() string {
	b.mu.Lock()
	path := b.path
	stale := links.IsRelay(path) && b.now().Sub(b.checkedAt) > recheck
	b.mu.Unlock()
	if path == "" {
		return b.find()
	}
	if stale {
		go b.find()
	}
	return path
}

// own 说这个请求是不是窗口自己发的：别的网站借浏览器发来的、换了域名指过来的都不接。
func (b *Bridge) own(r *http.Request) bool {
	host := "127.0.0.1:" + strconv.Itoa(b.Port())
	origin, has := r.Header["Origin"]
	return r.Host == host && (!has || (len(origin) == 1 && origin[0] == "http://"+host)) && r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

var errUnreachable = errors.New("unreachable")

func (b *Bridge) serve(w http.ResponseWriter, r *http.Request) {
	if !b.own(r) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	// 失败时直接断开，窗口就知道是连不上，不会把一页错误当成内容
	abort := func() { panic(http.ErrAbortHandler) }
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		abort()
	}
	headers := map[string]string{}
	for name, values := range r.Header {
		name = strings.ToLower(name)
		if hop[name] {
			continue
		}
		if name == "cookie" {
			headers[name] = strings.Join(values, "; ")
		} else {
			headers[name] = strings.Join(values, ", ")
		}
	}
	ctx := r.Context()
	request := tunnel.Request{Method: r.Method, Header: headers}
	if len(body) > 0 {
		request.Body = body
	}
	send := func() (*tunnel.Response, error) {
		base := b.choose()
		if base == "" {
			return nil, errUnreachable
		}
		res, err := b.fetch.Fetch(ctx, base+r.RequestURI, request)
		if err != nil {
			b.mu.Lock()
			if b.path == base {
				b.path = ""
			}
			b.mu.Unlock()
		}
		return res, err
	}
	// 路断了就换一条再试；写请求只有带着幂等键才能重发
	_, keyed := r.Header["Idempotency-Key"]
	again := (r.Method == http.MethodGet || keyed) && b.Path() != ""
	back, err := send()
	if err != nil && again && ctx.Err() == nil {
		back, err = send()
	}
	if err != nil {
		abort()
	}
	defer back.Body.Close()
	out := w.Header()
	for name, values := range back.Header {
		if !hop[strings.ToLower(name)] {
			out[http.CanonicalHeaderKey(name)] = values
		}
	}
	w.WriteHeader(back.Status)
	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}
	buf := make([]byte, 64*1024)
	for {
		n, err := back.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			abort()
		}
	}
}
