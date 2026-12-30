package tunnel

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// 隧道只需要 WebSocket 的一小部分：客户端一侧、文本与二进制消息、ping/pong、关闭。
// 不压缩（服务端和中转都关了压缩），不谈子协议。

const (
	opContinue = 0x0
	opText     = 0x1
	opBinary   = 0x2
	opClose    = 0x8
	opPing     = 0x9
	opPong     = 0xA

	// 服务端一帧最多 1 MiB，中转 32 MiB；超过就是对面坏了
	maxMessage = 32 << 20
	wsGUID     = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
)

type wsConn struct {
	conn net.Conn
	br   *bufio.Reader
	wmu  sync.Mutex
}

// dialWS 连上 ws:// 或 wss:// 地址并完成握手。ctx 只管握手这一段。
func dialWS(ctx context.Context, rawURL string) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	secure := u.Scheme == "wss"
	if !secure && u.Scheme != "ws" {
		return nil, fmt.Errorf("不是 WebSocket 地址：%s", u.Scheme)
	}
	host := u.Host
	if u.Port() == "" {
		host = net.JoinHostPort(u.Hostname(), map[bool]string{true: "443", false: "80"}[secure])
	}
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", host)
	if err != nil {
		return nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	if secure {
		secured := tls.Client(conn, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
		if err := secured.HandshakeContext(ctx); err != nil {
			conn.Close()
			return nil, err
		}
		conn = secured
	}
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	key := base64.StdEncoding.EncodeToString(nonce)
	path := u.RequestURI()
	request := "GET " + path + " HTTP/1.1\r\nHost: " + u.Host + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n"
	if _, err := io.WriteString(conn, request); err != nil {
		conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	res, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
	if err != nil {
		conn.Close()
		return nil, err
	}
	sum := sha1.Sum([]byte(key + wsGUID))
	if res.StatusCode != http.StatusSwitchingProtocols || !strings.EqualFold(res.Header.Get("Upgrade"), "websocket") || res.Header.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(sum[:]) {
		conn.Close()
		return nil, fmt.Errorf("对面没有接受 WebSocket：%s", res.Status)
	}
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{conn: conn, br: br}, nil
}

// read 返回下一条完整的消息；ping 就地回答，对面关了返回 io.EOF。
func (c *wsConn) read() (op byte, data []byte, err error) {
	var message []byte
	var kind byte
	for {
		var head [2]byte
		if _, err := io.ReadFull(c.br, head[:]); err != nil {
			return 0, nil, err
		}
		fin, code := head[0]&0x80 != 0, head[0]&0x0F
		// 服务端发来的帧不带掩码，保留位都该是 0
		if head[0]&0x70 != 0 || head[1]&0x80 != 0 {
			return 0, nil, errors.New("websocket: 帧格式不对")
		}
		size := uint64(head[1] & 0x7F)
		switch size {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			size = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			size = binary.BigEndian.Uint64(ext[:])
		}
		if size > maxMessage || uint64(len(message))+size > maxMessage {
			return 0, nil, errors.New("websocket: 消息太大")
		}
		payload := make([]byte, size)
		if _, err := io.ReadFull(c.br, payload); err != nil {
			return 0, nil, err
		}
		switch code {
		case opPing:
			if err := c.write(opPong, payload); err != nil {
				return 0, nil, err
			}
		case opPong:
		case opClose:
			_ = c.write(opClose, nil)
			return 0, nil, io.EOF
		case opText, opBinary:
			if message != nil {
				return 0, nil, errors.New("websocket: 上一条消息还没完")
			}
			kind, message = code, payload
			if fin {
				return kind, message, nil
			}
		case opContinue:
			if message == nil {
				return 0, nil, errors.New("websocket: 没头的续帧")
			}
			message = append(message, payload...)
			if fin {
				return kind, message, nil
			}
		default:
			return 0, nil, errors.New("websocket: 不认识的帧")
		}
	}
}

// write 发一条不分片的消息；可以从多个 goroutine 调用。
func (c *wsConn) write(op byte, data []byte) error {
	frame := make([]byte, 0, len(data)+14)
	frame = append(frame, 0x80|op)
	switch n := len(data); {
	case n < 126:
		frame = append(frame, 0x80|byte(n))
	case n <= 0xFFFF:
		frame = append(frame, 0x80|126, byte(n>>8), byte(n))
	default:
		frame = binary.BigEndian.AppendUint64(append(frame, 0x80|127), uint64(n))
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	frame = append(frame, mask[:]...)
	at := len(frame)
	frame = append(frame, data...)
	for i := range data {
		frame[at+i] ^= mask[i&3]
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	_, err := c.conn.Write(frame)
	return err
}

func (c *wsConn) close() {
	_ = c.conn.Close()
}
