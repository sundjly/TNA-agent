package bridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/sundjly/perimeter-agent/apps/desktop/tunnel"
)

// 本机转发和隧道：对着真的服务与中转（../test/bridge-fixture.ts 用 Node 把它们起在回环上）。
// 直连优先、断了走中转、别的网站借不走、断线时不装作有内容。

type fixture struct {
	Base, Token, Direct, ViaRelay string
	Big                           int
}

var fx fixture

func TestMain(m *testing.M) {
	stop, err := start()
	if err != nil {
		// CI 里设了 TNA_REQUIRE_FIXTURE，起不来算失败；本机没装依赖时说清楚再跳过
		fmt.Fprintln(os.Stderr, "起不来真服务端：", err)
		if os.Getenv("TNA_REQUIRE_FIXTURE") != "" {
			os.Exit(1)
		}
		fmt.Fprintln(os.Stderr, "跳过 bridge 的测试。先在仓库根目录 npm ci。")
		os.Exit(0)
	}
	code := m.Run()
	stop()
	os.Exit(code)
}

func start() (func(), error) {
	if _, err := os.Stat("../../../node_modules/ws"); err != nil {
		return nil, errors.New("仓库根目录没有 node_modules")
	}
	cmd := exec.Command("node", "../test/bridge-fixture.ts")
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	line := make(chan string, 1)
	go func() {
		text, _ := bufio.NewReaderSize(stdout, 1<<16).ReadString('\n')
		line <- text
		_, _ = io.Copy(io.Discard, stdout)
	}()
	select {
	case text := <-line:
		if err := json.Unmarshal([]byte(text), &fx); err != nil {
			_ = cmd.Process.Kill()
			return nil, fmt.Errorf("fixture 输出看不懂：%q", text)
		}
	case <-time.After(60 * time.Second):
		_ = cmd.Process.Kill()
		return nil, errors.New("fixture 一分钟没起来")
	}
	return func() {
		stdin.Close()
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
		}
	}, nil
}

// admin 以管理员身份直接问那台服务（不经隧道）。
func admin(t *testing.T, path string, body any) map[string]any {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, fx.Base+"/api/v1"+path, bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer "+fx.Token)
	req.Header.Set("X-Actor", "root")
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return out
}

type reply struct {
	status int
	header http.Header
	text   string
}

// call 经转发端口发一个请求；host 留空就是端口自己的地址。
func call(port int, method, path string, headers map[string]string, body any) (reply, error) {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), reader)
	if err != nil {
		return reply{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for name, value := range headers {
		if name == "host" {
			req.Host = value
		} else {
			req.Header.Set(name, value)
		}
	}
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DisableCompression: true}}
	res, err := client.Do(req)
	if err != nil {
		return reply{}, err
	}
	defer res.Body.Close()
	text, err := io.ReadAll(res.Body)
	return reply{res.StatusCode, res.Header, string(text)}, err
}

func newBridge(t *testing.T, urls ...string) *Bridge {
	t.Helper()
	b := New(urls, tunnel.NewClient())
	if _, err := b.Listen(0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	return b
}

func uuid() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

func TestPairLoginReadWriteThroughTunnel(t *testing.T) {
	admin(t, "/remote", map[string]any{"mode": "network"})
	b := newBridge(t, fx.ViaRelay, fx.Direct)
	origin := fmt.Sprintf("http://127.0.0.1:%d", b.Port())
	code, _ := admin(t, "/devices/pairings", map[string]any{})["code"].(string)
	paired, err := call(b.Port(), "POST", "/auth/device", map[string]string{"origin": origin}, map[string]any{"code": code, "name": "笔记本", "platform": "web"})
	if err != nil || paired.status != 200 {
		t.Fatalf("配对：%v %d %s", err, paired.status, paired.text)
	}
	if b.Path() != fx.Direct {
		t.Fatalf("应走直连，走的是 %q", b.Path())
	}
	cookies := paired.header.Values("Set-Cookie")
	if len(cookies) == 0 {
		t.Fatal("没发 cookie")
	}
	cookie := strings.SplitN(cookies[0], ";", 2)[0]
	got, err := call(b.Port(), "GET", "/api/v1/me", map[string]string{"cookie": cookie}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var me struct{ Actor, CsrfToken string }
	_ = json.Unmarshal([]byte(got.text), &me)
	if me.Actor != "root" {
		t.Fatalf("me = %s", got.text)
	}
	write := func() reply {
		r, err := call(b.Port(), "POST", "/api/v1/me/preferences", map[string]string{"cookie": cookie, "origin": origin, "x-csrf-token": me.CsrfToken, "idempotency-key": uuid()},
			map[string]any{"theme": "ocean", "mode": "auto", "glass": true, "lang": "zh", "notify": true})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := write(); r.status != 200 {
		t.Fatalf("写：%d %s", r.status, r.text)
	}

	admin(t, "/remote", map[string]any{"mode": "relay"})
	if r := write(); r.status != 200 {
		t.Fatalf("带幂等键的写请求应换条路重发：%d %s", r.status, r.text)
	}
	if b.Path() != fx.ViaRelay {
		t.Fatalf("应走中转，走的是 %q", b.Path())
	}
	admin(t, "/remote", map[string]any{"mode": "network"})
	b.Reset()
	if r, err := call(b.Port(), "GET", "/api/v1/me", map[string]string{"cookie": cookie}, nil); err != nil || r.status != 200 {
		t.Fatalf("换回来之后：%v %d", err, r.status)
	}
	if b.Path() != fx.Direct {
		t.Fatalf("应换回直连，走的是 %q", b.Path())
	}
}

func TestForeignSitesAreRefusedAndOfflineDisconnects(t *testing.T) {
	admin(t, "/remote", map[string]any{"mode": "network"})
	b := newBridge(t, fx.ViaRelay, fx.Direct)
	for _, headers := range []map[string]string{{"host": "evil.example"}, {"origin": "https://evil.example"}, {"sec-fetch-site": "cross-site"}} {
		if r, err := call(b.Port(), "GET", "/auth/config", headers, nil); err != nil || r.status != 403 {
			t.Fatalf("%v 应被拒：%v %d", headers, err, r.status)
		}
	}
	if r, err := call(b.Port(), "GET", "/auth/config", nil, nil); err != nil || r.status != 200 {
		t.Fatalf("自己的请求：%v %d", err, r.status)
	}
	admin(t, "/remote", map[string]any{"mode": "off"})
	if r, err := call(b.Port(), "GET", "/auth/config", nil, nil); err == nil {
		t.Fatalf("电脑不在时应直接断开，却回了 %d %q", r.status, r.text)
	}
	admin(t, "/remote", map[string]any{"mode": "network"})
	if r, err := call(b.Port(), "GET", "/auth/config", nil, nil); err != nil || r.status != 200 {
		t.Fatalf("回来之后：%v %d", err, r.status)
	}
}

func TestPortFallsBackWhenTaken(t *testing.T) {
	a := newBridge(t, fx.Direct)
	other := New([]string{fx.Direct}, tunnel.NewClient())
	port, err := other.Listen(a.Port())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if port == a.Port() {
		t.Fatal("端口被占了应换一个")
	}
	// 没被占时用回原来那个
	free, _ := net.Listen("tcp", "127.0.0.1:0")
	want := free.Addr().(*net.TCPAddr).Port
	free.Close()
	third := New([]string{fx.Direct}, tunnel.NewClient())
	defer third.Close()
	if got, err := third.Listen(want); err != nil || got != want {
		t.Fatalf("空着的端口应照用：%d != %d (%v)", got, want, err)
	}
}

// 比流量窗口大的响应：不发确认帧的话对面会停在 1 MiB。两条路都要走得完，内容一个字节不差。
func TestLargeBodyNeedsAcks(t *testing.T) {
	admin(t, "/remote", map[string]any{"mode": "network"})
	for _, address := range []string{fx.Direct, fx.ViaRelay} {
		client := tunnel.NewClient()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		res, err := client.Fetch(ctx, address+"/tna/big.js", tunnel.Request{})
		if err != nil {
			t.Fatalf("%s: %v", address[:5], err)
		}
		body, err := io.ReadAll(res.Body)
		if err != nil || res.Status != 200 || len(body) != fx.Big {
			t.Fatalf("%s: %d，读到 %d 字节，应有 %d（%v）", address[:5], res.Status, len(body), fx.Big, err)
		}
		if _, err := base64.StdEncoding.DecodeString(string(body)); err != nil {
			t.Fatalf("%s: 内容坏了：%v", address[:5], err)
		}
		cancel()
		client.Close()
	}
}

// 钥匙的后一半是电脑公钥的指纹：对不上就不是配对的那台，握手要失败，一个请求也不发。
func TestWrongKeyIsRefused(t *testing.T) {
	admin(t, "/remote", map[string]any{"mode": "network"})
	head, key, _ := strings.Cut(fx.Direct, "#")
	raw, _ := base64.RawURLEncoding.DecodeString(key)
	for name, at := range map[string]int{"口令": 3, "指纹": 20} {
		bad := bytes.Clone(raw)
		bad[at] ^= 1
		client := tunnel.NewClient()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		_, err := client.Fetch(ctx, head+"#"+base64.RawURLEncoding.EncodeToString(bad)+"/auth/config", tunnel.Request{})
		var te *tunnel.Error
		if !errors.As(err, &te) {
			t.Fatalf("改了%s应握手失败，得到 %v", name, err)
		}
		cancel()
		client.Close()
	}
	client := tunnel.NewClient()
	defer client.Close()
	if _, err := client.Fetch(context.Background(), "http://127.0.0.1:1/x", tunnel.Request{}); err == nil {
		t.Fatal("不是隧道地址应报错")
	}
}

// 请求方走了，读到一半的响应要停下，隧道还能接着用。
func TestCancelMidBodyKeepsTunnelUsable(t *testing.T) {
	admin(t, "/remote", map[string]any{"mode": "network"})
	client := tunnel.NewClient()
	defer client.Close()
	ctx, cancel := context.WithCancel(context.Background())
	res, err := client.Fetch(ctx, fx.Direct+"/tna/big.js", tunnel.Request{})
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 1000)
	if _, err := io.ReadFull(res.Body, buf); err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err := io.ReadAll(res.Body); err == nil {
		t.Fatal("取消之后应读不下去")
	}
	again, err := client.Fetch(context.Background(), fx.Direct+"/auth/config", tunnel.Request{})
	if err != nil || again.Status != 200 {
		t.Fatalf("取消之后隧道应还能用：%v", err)
	}
	again.Body.Close()
}
