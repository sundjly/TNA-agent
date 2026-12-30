package main

import (
	"context"
	"encoding/base64"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

// 向导页能调外壳，服务器的网页不能：认向导页只认这个系统上真正的那个来源。
func TestOnlyTheBundledPageIsTheShell(t *testing.T) {
	if !isShell(shellOrigin + "welcome.html") {
		t.Fatal("自带的向导页应该算")
	}
	for _, url := range []string{
		"", "about:blank", "http://mygo.localhost/welcome.html",
		"http://127.0.0.1:8788/", "http://127.0.0.1:8788/welcome.html", "https://tna.example.com/#mygo://localhost/",
		"mygo://localhost.example.com/welcome.html", "http://mygo.localhost.example.com/", "http://mygo.localhost:8788/", "https://mygo.localhost/",
	} {
		if isShell(url) {
			t.Errorf("%q 不是向导页", url)
		}
	}
}

// 外壳装载向导页那一次要放行（Windows 上会被拿来问）；带了参数的、别的自带文件、别处的同名页不算。
func TestOnlyTheWelcomePageItselfIsLetThrough(t *testing.T) {
	if !isWelcome("mygo://localhost/welcome.html") {
		t.Fatal("向导页自己被拦了：Windows 上窗口会停在白页")
	}
	for _, url := range []string{
		"mygo://localhost/welcome.html?x=1", "mygo://localhost/welcome.html#login=abc", "mygo://localhost/", "mygo://localhost/welcome.js",
		"http://mygo.localhost/welcome.html", "https://evil.example/welcome.html", "mygo://evil/welcome.html", "",
	} {
		if isWelcome(url) {
			t.Errorf("isWelcome(%q)", url)
		}
	}
}

// 页面沙箱：做得成就不动；做不成才关；人自己设过开关的（设成什么都算，空的也算）不动。
func TestWebSandboxIsOnlyTurnedOffWhereItCannotWork(t *testing.T) {
	lookup := func(vars map[string]string) func(string) (string, bool) {
		return func(name string) (string, bool) { value, ok := vars[name]; return value, ok }
	}
	probed := 0
	works := func(ok bool) func() bool { return func() bool { probed++; return ok } }
	if needsSandboxOff(lookup(nil), works(true)) {
		t.Error("沙箱做得成却关了")
	}
	if !needsSandboxOff(lookup(nil), works(false)) {
		t.Error("沙箱做不成却没关：应用会在开第一个窗口时中止")
	}
	for _, value := range []string{"1", "0", ""} {
		probed = 0
		if needsSandboxOff(lookup(map[string]string{sandboxOff: value}), works(false)) || probed != 0 {
			t.Errorf("人把开关设成了 %q，应用不该再动它", value)
		}
	}
}

// 关沙箱的开关不跟着环境传给别的程序。
func TestTheSandboxSwitchStaysWithTheApp(t *testing.T) {
	got := without([]string{"PATH=/bin", sandboxOff + "=1", "HOME=/h", sandboxNote + "=1", sandboxOff + "_X=keep"}, sandboxOff, sandboxNote)
	if want := []string{"PATH=/bin", "HOME=/h", sandboxOff + "_X=keep"}; !slices.Equal(got, want) {
		t.Errorf("得到 %q，要 %q", got, want)
	}
}

// 页面要下载东西：先问人存到哪儿；取消就不下，选了就存到选的地方。
func TestDownloadsAskWhereToSave(t *testing.T) {
	original := chooseSave
	defer func() { chooseSave = original }()
	var asked mygo.SaveDialogOptions
	answer := ""
	chooseSave = func(options mygo.SaveDialogOptions) string { asked = options; return answer }

	e := &mygo.DownloadEvent{URL: "https://tna.example.com/export", SuggestedName: "export.json", Path: "/home/me/Downloads/export.json"}
	saveTo(e, nil)
	if asked.DefaultPath != "/home/me/Downloads/export.json" {
		t.Errorf("对话框里该先填好「下载」里的那个名字，填的是 %q", asked.DefaultPath)
	}
	if !e.DefaultPrevented() {
		t.Error("人取消了，却还是下了")
	}

	answer = "/home/me/Desktop/report.json"
	e = &mygo.DownloadEvent{URL: "https://tna.example.com/export", SuggestedName: "export.json", Path: "/home/me/Downloads/export.json"}
	saveTo(e, nil)
	if e.DefaultPrevented() || e.Path != answer {
		t.Errorf("人选了 %q，结果：取消=%v，存到 %q", answer, e.DefaultPrevented(), e.Path)
	}
}

// 页面报来的新地址只认同一把钥匙的：换路可以，换钥匙不行。
func TestLearnedAddressesKeepTheKey(t *testing.T) {
	mine, theirs := strings.Repeat("A", 43), strings.Repeat("B", 43)
	known := []string{"e2e:http://192.168.1.9:8789#" + mine, "relay:https://relay.example.com#" + mine}
	got := sameComputer(known, []string{
		"e2e:http://10.0.0.7:8789#" + mine, "relay:https://evil.example.com#" + theirs, "https://plain.example.com", "relay:https://relay2.example.com#" + mine, "e2e:http://10.0.0.7:8789#" + mine,
	})
	if strings.Join(got, " ") != "e2e:http://10.0.0.7:8789#"+mine+" relay:https://relay2.example.com#"+mine {
		t.Fatalf("留下的是 %v", got)
	}
	if got := sameComputer(nil, []string{"relay:https://evil.example.com#" + theirs}); len(got) != 0 {
		t.Fatalf("本来没有钥匙，什么都不该记：%v", got)
	}
}

// 没有来源的调用（查不出是哪个页面发的）一律不放行；别的服务不受这道闸管。
func TestShellCallsNeedAShellPage(t *testing.T) {
	called := false
	next := func(context.Context) (any, error) { called = true; return "ok", nil }
	for _, method := range []string{"Shell.State", "Shell.Act"} {
		if _, err := onlyShell(context.Background(), mygo.CallInfo{Method: method}, next); err == nil || called {
			t.Fatalf("%s 没有页面也放行了", method)
		}
	}
	if got, err := onlyShell(context.Background(), mygo.CallInfo{Method: "Other.Thing"}, next); err != nil || got != "ok" {
		t.Fatalf("别的方法不该被拦：%v %v", got, err)
	}
}

// 页面说的话只走一条窄缝：debug 级别、约定的前缀、base64、不超过上限。
func TestHostMessages(t *testing.T) {
	say := func(level mygo.ConsoleLevel, text string) (string, bool) {
		raw, ok := hostMessage(mygo.ConsoleMessage{Level: level, Text: text})
		return string(raw), ok
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(`{"type":"waiting","count":2}`))
	if got, ok := say(mygo.ConsoleDebug, hostPrefix+encoded); !ok || got != `{"type":"waiting","count":2}` {
		t.Fatalf("约定的格式没认出来：%q %v", got, ok)
	}
	for name, text := range map[string]string{"没有前缀": encoded, "不是 base64": hostPrefix + "{}", "太长": hostPrefix + strings.Repeat("A", 128*1024)} {
		if _, ok := say(mygo.ConsoleDebug, text); ok {
			t.Errorf("%s 也认了", name)
		}
	}
	if _, ok := say(mygo.ConsoleLog, hostPrefix+encoded); ok {
		t.Error("只认 debug 级别")
	}
	for value, want := range map[any]int{float64(3): 3, float64(0): 0, float64(-1): 0, 2.5: 0, "3": 0, nil: 0, float64(1 << 40): 0} {
		if got := count(value); got != want {
			t.Errorf("count(%v) = %d，应该是 %d", value, got, want)
		}
	}
}

func TestLinksHandedToTheSystem(t *testing.T) {
	for _, link := range []string{"https://example.com/a", "http://127.0.0.1:1/", "mailto:a@example.com", "vscode://file/x", "cursor://file/x", "zed://file/x"} {
		if !openable(link) {
			t.Errorf("%q 应该能交给系统打开", link)
		}
	}
	for _, link := range []string{"", "file:///etc/passwd", "javascript:alert(1)", "smb://host/share", "tna://open", "ms-msdt:/id", "data:text/html,x"} {
		if openable(link) {
			t.Errorf("%q 不该交给系统打开", link)
		}
	}
}

func TestSmallHelpers(t *testing.T) {
	if got := linkIn([]string{"--hidden", "TNA://open?to=%23%2Fpolicy", "tna://second"}); got != "TNA://open?to=%23%2Fpolicy" {
		t.Errorf("linkIn = %q", got)
	}
	if got := linkIn([]string{"--hidden", "https://tna.example.com"}); got != "" {
		t.Errorf("linkIn = %q", got)
	}
	if got := portOf("http://127.0.0.1:8788/x"); got != 8788 {
		t.Errorf("portOf = %d", got)
	}
	if got := portOf("not a url"); got != 0 {
		t.Errorf("portOf = %d", got)
	}
	if host, name := hostOf("http://[::1]:9000/"); host != "[::1]:9000" || name != "::1" {
		t.Errorf("hostOf = %q %q", host, name)
	}
	if got := clip("中文很长的一句话", 4); got != "中文很长" {
		t.Errorf("clip = %q", got)
	}
	if !canceled(&mygo.LoadError{Code: -999}) || !canceled(&mygo.LoadError{Description: "Load request cancelled"}) || canceled(&mygo.LoadError{Code: 2, Description: "Could not connect: Connection refused"}) {
		t.Error("canceled 认错了")
	}
}

// 测试用的遥控（看窗口、在页面里跑脚本、替人选文件夹）只进带 automation 标签的构建；发出去的安装包里不能有。
func TestAutomationStaysOutOfReleaseBuilds(t *testing.T) {
	raw, err := os.ReadFile("automation.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(raw), "//go:build automation\n") {
		t.Fatal("automation.go 要以 //go:build automation 开头")
	}
	entries, _ := os.ReadDir(".")
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || e.Name() == "automation.go" || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		text, _ := os.ReadFile(e.Name())
		for _, word := range []string{"plugins/automation", "TNA_SMOKE_PICK"} {
			if strings.Contains(string(text), word) {
				t.Errorf("%s 里出现了 %s", e.Name(), word)
			}
		}
	}
	config, _ := os.ReadFile("package.json")
	workflow, _ := os.ReadFile("../../.github/workflows/apps.yml")
	for name, text := range map[string]string{"package.json": string(config), "apps.yml": string(workflow)} {
		if strings.Contains(text, "mygo build -tags") || strings.Contains(text, "mygo build -debug") {
			t.Errorf("%s 里的发布构建带了测试用的开关", name)
		}
	}
}
