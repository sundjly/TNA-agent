package links

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
)

// 和 ../test/links.test.js 读同一份用例：两种写法必须给出一样的答案。
type vectors struct {
	PrivateHost struct{ Yes, No []string }
	ParseTarget []struct {
		In       string
		Out      *Target
		Insecure bool
	}
	Tunnel []struct {
		In       string
		IsTunnel bool
		IsRelay  bool
		Shown    string
	}
	Tidy      []struct{ In, Out []string }
	Preferred []struct{ In, Out []string }
	PairURL   []struct{ URL, Code, Name, Out string } `json:"pairUrl"`
	ParseOpen []struct {
		In  string
		Out *string
	}
	Navigation []struct {
		Base  string
		Steps [][]any
	}
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../test/links-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.ParseTarget) < 20 || len(v.Navigation) == 0 || len(v.ParseOpen) == 0 || len(v.PairURL) == 0 {
		t.Fatal("用例没读全")
	}
	return v
}

func TestSharedVectors(t *testing.T) {
	v := load(t)
	for _, host := range v.PrivateHost.Yes {
		if !PrivateHost(host) {
			t.Errorf("PrivateHost(%q) 应为真", host)
		}
	}
	for _, host := range v.PrivateHost.No {
		if PrivateHost(host) {
			t.Errorf("PrivateHost(%q) 应为假", host)
		}
	}
	for _, c := range v.ParseTarget {
		got, err := ParseTarget(c.In)
		if c.Insecure {
			if !errors.Is(err, ErrInsecure) {
				t.Errorf("ParseTarget(%q) = %v, %v，应拒绝", c.In, got, err)
			}
			continue
		}
		if err != nil || !reflect.DeepEqual(got, c.Out) {
			t.Errorf("ParseTarget(%q) = %+v, %v，应为 %+v", c.In, got, err, c.Out)
		}
	}
	for _, c := range v.Tunnel {
		if IsTunnel(c.In) != c.IsTunnel || IsRelay(c.In) != c.IsRelay || Shown(c.In) != c.Shown {
			t.Errorf("%q: %v %v %q", c.In, IsTunnel(c.In), IsRelay(c.In), Shown(c.In))
		}
	}
	for _, c := range v.Tidy {
		if got := Tidy(c.In); !reflect.DeepEqual(got, c.Out) {
			t.Errorf("Tidy(%v) = %v", c.In, got)
		}
	}
	for _, c := range v.Preferred {
		if got := Preferred(c.In); !reflect.DeepEqual(got, c.Out) {
			t.Errorf("Preferred(%v) = %v", c.In, got)
		}
	}
	for _, c := range v.PairURL {
		if got := PairURL(c.URL, c.Code, c.Name); got != c.Out {
			t.Errorf("PairURL = %q，应为 %q", got, c.Out)
		}
	}
	for _, c := range v.ParseOpen {
		want := ""
		if c.Out != nil {
			want = *c.Out
		}
		if got := ParseOpen(c.In); got != want {
			t.Errorf("ParseOpen(%q) = %q，应为 %q", c.In, got, want)
		}
	}
	for _, c := range v.Navigation {
		nav := NewNavigation(c.Base)
		for _, step := range c.Steps {
			if got := nav.Allow(step[0].(string)); got != step[1].(bool) {
				t.Errorf("%s: Allow(%q) = %v", c.Base, step[0], got)
			}
		}
	}
}

// 浏览器肯收、但会被改写成另一个地址的怪写法，这边一律不认：
// 不然这里当成内网主机名放行明文，页面实际连的却是公网。
func TestOddHostsAreRefused(t *testing.T) {
	for _, in := range []string{
		"http://134744072",         // 十进制整数 = 8.8.8.8
		"http://0x8.0x8.0x8.0x8",   // 十六进制
		"http://8.8.2056",          // 省略段
		"http://010.1.1.1x",        // 末段不是数字但像
		"http://010.0.0.1",         // 八进制：浏览器读成 8.0.0.1，是公网
		"http://192.168.010.1",     //
		"http://00.0.0.1",          //
		"http://1.2.3.4.5",         //
		"http:\\\\evil.com",        // 反斜杠
		"http://evil.com\\@studio", //
		"http://stu dio",           //
		"http://[::ffff:8.8.8.8]",  //
		"http://[fe80::1%25eth0]",  //
		"http://studio:99999",      //
		"http://a_b%2e.com",        //
	} {
		if got, err := ParseTarget(in); got != nil || (err != nil && !errors.Is(err, ErrInsecure)) {
			t.Errorf("ParseTarget(%q) = %+v, %v", in, got, err)
		}
		if nav := NewNavigation("http://studio"); nav.Allow(in) {
			t.Errorf("Allow(%q)", in)
		}
	}
	key := strings.Repeat("A", 43)
	if IsTunnel("e2e:http://ev\u00a0il#"+key) || IsTunnel("relay:https://ev\u2028il#"+key) || !IsTunnel("relay:https://relay.example.com#"+key) {
		t.Error("隧道地址的主机里不能有空白")
	}
	if TunnelKey("relay:https://relay.example.com#"+key) != key || TunnelKey("https://relay.example.com#"+key) != "" {
		t.Error("TunnelKey")
	}
	if Origin("http://0.0.0.0:1") != "http://0.0.0.0:1" || Origin("http://10.0.0.1") != "http://10.0.0.1" {
		t.Error("单独一个 0 是正常的一段")
	}
	if Origin("https://例え.jp/x") != "https://xn--r8jz45g.jp" {
		t.Errorf("国际化域名: %q", Origin("https://例え.jp/x"))
	}
	if got := Origin("http://[FD7A:0:0::1]:8789/x"); got != "http://[fd7a::1]:8789" {
		t.Errorf("IPv6: %q", got)
	}
}

// 页面存文件用的是它自己的 blob: 链接；别的站的、没有站的都不算。
func TestAPagesOwnDataIsItsOwn(t *testing.T) {
	nav := NewNavigation("http://127.0.0.1:8789")
	for target, want := range map[string]bool{
		"blob:http://127.0.0.1:8789/3f0c7e0a-5b1c-4b4e-9d57-0c6f3a8f2a11": true,
		"blob:http://127.0.0.1:8790/3f0c7e0a-5b1c-4b4e-9d57-0c6f3a8f2a11": false,
		"blob:https://evil.com/3f0c7e0a":                                  false,
		"blob:null/3f0c7e0a":                                              false,
		"blob:":                                                           false,
		"http://127.0.0.1:8789/tna/":                                      false,
		"data:text/html,hi":                                               false,
	} {
		if got := nav.OwnData(target); got != want {
			t.Errorf("OwnData(%q) = %v，应为 %v", target, got, want)
		}
	}
	if NewNavigation("").OwnData("blob:/x") || NewNavigation("").OwnData("blob:http://127.0.0.1:8789/x") {
		t.Error("还没连上哪台服务器时，什么都不算自己的")
	}
	if nav.Allow("blob:http://127.0.0.1:8789/x") {
		t.Error("blob: 不是服务器的页面：真跳过去了要被带回来")
	}
}
