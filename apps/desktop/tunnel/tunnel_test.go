package tunnel

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

// 一条握手已经完成的假连接：发出去的帧没人看，收到的帧由测试直接喂给 receive。
func fakeLine(t *testing.T) *line {
	t.Helper()
	a, b := net.Pipe()
	go func() { _, _ = io.Copy(io.Discard, b) }()
	key := make([]byte, 32)
	out, err := aead(key)
	if err != nil {
		t.Fatal(err)
	}
	l := &line{ws: &wsConn{conn: a}, out: out, in: out, streams: map[uint32]*stream{}, next: 1, done: make(chan struct{})}
	l.idle = time.AfterFunc(time.Hour, l.idled)
	t.Cleanup(func() { l.close("test"); _ = b.Close() })
	return l
}

// 请求刚登记、连接正好挂断（空闲到点、读出错、睡醒后重置）：请求得到一个错误，应用不能崩。
// 以前登记在先、收响应的一头后备，挂断的协程会踩到空指针。
func TestCloseWhileARequestRegisters(t *testing.T) {
	registered = func(l *line) { l.close("idle") }
	l := fakeLine(t)
	_, err := l.fetch(context.Background(), "/", Request{})
	registered = nil
	if reason(err) != "idle" {
		t.Fatalf("连接断了，请求应该拿到断开的原因：%v", err)
	}
	// 不靠钩子，真的并发着来一遍
	for range 2000 {
		l := fakeLine(t)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := l.fetch(context.Background(), "/", Request{}); err == nil {
				t.Error("连接都断了，请求不该成功")
			}
		}()
		go func() { defer wg.Done(); l.close("idle") }()
		wg.Wait()
	}
}

// 开一个请求，返回它的编号和等结果的通道。
func begin(t *testing.T, l *line) (uint32, chan error, chan *Response) {
	t.Helper()
	failed, got := make(chan error, 1), make(chan *Response, 1)
	go func() {
		res, err := l.fetch(context.Background(), "/", Request{})
		if err != nil {
			failed <- err
			return
		}
		got <- res
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		l.mu.Lock()
		n := len(l.streams)
		l.mu.Unlock()
		if n == 1 {
			return l.next - 1, failed, got
		}
		if time.Now().After(deadline) {
			t.Fatal("请求没有登记上")
		}
		time.Sleep(time.Millisecond)
	}
}

func reason(err error) string {
	var known *Error
	if errors.As(err, &known) {
		return known.Reason
	}
	return ""
}

func TestOddFramesFromThePeer(t *testing.T) {
	wait := func(t *testing.T, failed chan error) string {
		t.Helper()
		select {
		case err := <-failed:
			return reason(err)
		case <-time.After(5 * time.Second):
			t.Fatal("请求一直没有结果")
			return ""
		}
	}
	t.Run("响应头还没到就结束：等的人拿到错误，不是一直等", func(t *testing.T) {
		l := fakeLine(t)
		id, failed, _ := begin(t, l)
		l.receive(frameEnd, id, nil)
		if got := wait(t, failed); got != "frame" {
			t.Fatalf("原因是 %q", got)
		}
	})
	for name, head := range map[string]string{"状态码不像话": `{"status":42,"headers":{}}`, "不是 JSON": `nope`} {
		t.Run(name+"：断开", func(t *testing.T) {
			l := fakeLine(t)
			id, failed, _ := begin(t, l)
			l.receive(frameHead, id, []byte(head))
			if got := wait(t, failed); got != "frame" {
				t.Fatalf("原因是 %q", got)
			}
		})
	}
	t.Run("不等确认一直发：攒到上限就断开，不由着它占内存", func(t *testing.T) {
		l := fakeLine(t)
		id, _, got := begin(t, l)
		l.receive(frameHead, id, []byte(`{"status":200,"headers":{"content-type":"text/plain"}}`))
		res := <-got
		block := make([]byte, chunk)
		for sent := 0; sent <= heldMax; sent += len(block) {
			l.receive(frameBody, id, block)
		}
		l.mu.Lock()
		closed := l.closed
		l.mu.Unlock()
		if !closed {
			t.Fatal("攒了这么多还没断开")
		}
		if _, err := io.ReadAll(res.Body); reason(err) != "frame" {
			t.Fatalf("读到头应该是个错误：%v", err)
		}
	})
	t.Run("守规矩的响应照常读完", func(t *testing.T) {
		l := fakeLine(t)
		id, _, got := begin(t, l)
		l.receive(frameHead, id, []byte(`{"status":201,"headers":{"set-cookie":["a=1","b=2"]}}`))
		res := <-got
		l.receive(frameBody, id, []byte("hello "))
		l.receive(frameBody, id, []byte("world"))
		l.receive(frameEnd, id, nil)
		body, err := io.ReadAll(res.Body)
		if err != nil || string(body) != "hello world" || res.Status != 201 || len(res.Header.Values("set-cookie")) != 2 {
			t.Fatalf("%q %v %d %v", body, err, res.Status, res.Header)
		}
	})
}

// 空闲的定时器响了，但这时已经有新请求在路上：不挂断。
func TestIdleTimerSparesABusyLine(t *testing.T) {
	l := fakeLine(t)
	id, _, got := begin(t, l)
	l.idle.Reset(time.Millisecond)
	time.Sleep(50 * time.Millisecond)
	l.mu.Lock()
	closed := l.closed
	l.mu.Unlock()
	if closed {
		t.Fatal("有请求在等，连接却被当成空闲挂断了")
	}
	l.receive(frameHead, id, []byte(`{"status":200,"headers":{}}`))
	l.receive(frameEnd, id, nil)
	<-got
	// 没有请求了，到点照常挂断
	l.idle.Reset(time.Millisecond)
	time.Sleep(50 * time.Millisecond)
	l.mu.Lock()
	closed = l.closed
	l.mu.Unlock()
	if !closed {
		t.Fatal("空闲了却没有挂断")
	}
}
