package main

import (
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/core"
	"github.com/sundjly/perimeter-agent/apps/desktop/links"
)

// pairLink 拼一条 tna://pair 链接，和网页、命令行给出来的是一个写法。
func pairLink(t *testing.T, code, name string, addresses ...string) *links.Target {
	t.Helper()
	query := url.Values{"url": addresses}
	if code != "" {
		query.Set("code", code)
	}
	if name != "" {
		query.Set("name", name)
	}
	target, err := links.ParseTarget("tna://pair?" + query.Encode())
	if err != nil || target == nil {
		t.Fatalf("链接没认出来：%v %v", target, err)
	}
	return target
}

// asked 记下问了什么，并按 answer 回答（点第几个按钮）。
type asked struct {
	answer    int
	questions []mygo.MessageOptions
}

func (a *asked) ask(options mygo.MessageOptions) int {
	a.questions = append(a.questions, options)
	return a.answer
}

// 系统递进来的配对链接：没连过的服务器先问，人不答应就什么都不做；记着的服务器不带配对码不问，带了配对码也先问。
func TestPairLinksAskBeforeActing(t *testing.T) {
	core.SetLocale("en")
	mine, theirs := strings.Repeat("A", 43), strings.Repeat("B", 43)
	saved := []core.Server{
		{ID: "1", URL: "https://team.example.com", Name: "team"},
		{ID: "2", URL: "http://127.0.0.1:50123", Name: "studio", URLs: []string{"e2e:http://192.168.1.9:8789#" + mine, "relay:https://relay.example.com#" + mine}},
	}
	const code = "ABCDE-FGHJK"
	// 第 0 个按钮是答应；别的按钮、关掉对话框（-1）、没见过的数都不算
	answers := map[int]bool{0: true, 1: false, -1: false, 2: false}
	// plan 问一次话（或者不问），返回要做的事、指的是哪一台、问了什么
	plan := func(t *testing.T, target *links.Target, servers []core.Server, answer, questions int) (linkAction, int, mygo.MessageOptions) {
		t.Helper()
		dialog := &asked{answer: answer}
		action, at := planLink(target, servers, dialog.ask)
		if len(dialog.questions) != questions {
			t.Fatalf("%v：应该问 %d 次，问了 %d 次", target.URLs, questions, len(dialog.questions))
		}
		if questions == 0 {
			return action, at, mygo.MessageOptions{}
		}
		return action, at, dialog.questions[0]
	}
	const newWarning = "\n\nThis link was opened from another app. Once connected, this server opens in the background every time TNA starts and can send you notifications. Cancel if you don't recognize the address."
	const pairWarning = "\n\nThis link was opened from another app. If you continue, this server's window leaves its current page to pair. If someone else made the code, you'd be signed in as them. Cancel if you didn't ask for this."

	t.Run("没连过的：问，问的话里是地址和名字；只有点了连接才做", func(t *testing.T) {
		target := pairLink(t, code, "studio", "https://evil.example.com")
		for answer, yes := range answers {
			action, at, q := plan(t, target, saved, answer, 1)
			if want := map[bool]linkAction{true: linkConnectNew, false: linkIgnore}[yes]; action != want || at != -1 {
				t.Fatalf("点第 %d 个按钮：action=%v at=%d", answer, action, at)
			}
			if q.Message != "Connect to this server?" || q.Detail != "https://evil.example.com\nName given in the link: studio"+newWarning {
				t.Fatalf("问的话不对：%q / %q", q.Message, q.Detail)
			}
			if strings.Join(q.Buttons, "|") != "Connect|Cancel" || q.DefaultButton != 1 || q.CancelButton != 1 || q.Type != mygo.MessageQuestion {
				t.Fatalf("按钮不对：%v 默认 %d 取消 %d", q.Buttons, q.DefaultButton, q.CancelButton)
			}
		}
	})

	t.Run("没连过的：不带配对码、一台都没记着、别人的钥匙，都问", func(t *testing.T) {
		for name, c := range map[string]struct {
			target  *links.Target
			servers []core.Server
			detail  string
		}{
			"不带配对码":      {pairLink(t, "", "", "https://evil.example.com"), saved, "https://evil.example.com"},
			"一台都没记着":     {pairLink(t, code, "", "https://team.example.com"), nil, "https://team.example.com"},
			"同一个中转别人的钥匙": {pairLink(t, code, "", "relay:https://relay.example.com#"+theirs), saved, "https://relay.example.com"},
			"端口不一样":      {pairLink(t, "", "", "https://team.example.com:8443"), saved, "https://team.example.com:8443"},
			"好几个地址":      {pairLink(t, "", "", "https://a.example.com", "e2e:http://10.0.0.7:8789#"+theirs, "relay:https://r.example.com#"+theirs), saved, "https://a.example.com\nhttp://10.0.0.7:8789\nhttps://r.example.com"},
		} {
			if action, at, q := plan(t, c.target, c.servers, 1, 1); action != linkIgnore || at != -1 || q.Message != "Connect to this server?" || q.Detail != c.detail+newWarning {
				t.Errorf("%s：action=%v at=%d %q / %q", name, action, at, q.Message, q.Detail)
			}
			// 钥匙不给人看
			if _, _, q := plan(t, c.target, c.servers, 0, 1); strings.Contains(q.Detail, theirs) {
				t.Errorf("%s：问的话里有钥匙", name)
			}
		}
	})

	t.Run("记着的，不带配对码：不问，打开它的窗口", func(t *testing.T) {
		for name, c := range map[string]struct {
			target *links.Target
			at     int
		}{
			"直连的地址":           {pairLink(t, "", "", "https://team.example.com"), 0},
			"隧道地址":            {pairLink(t, "", "whatever", "relay:https://relay.example.com#"+mine), 1},
			"同一把钥匙、没见过的地址":    {pairLink(t, "", "", "e2e:http://10.0.0.7:8789#"+mine, "relay:https://relay2.example.com#"+mine), 1},
			"本机转发的端口":         {pairLink(t, "", "", "http://127.0.0.1:50123"), 1},
			"记着的排在没见过的后面":     {pairLink(t, "", "", "https://evil.example.com", "https://team.example.com"), 0},
			"两台记着的拼在一起：算前面那台": {pairLink(t, "", "", "relay:https://relay.example.com#"+mine, "https://team.example.com"), 1},
		} {
			if action, at, _ := plan(t, c.target, saved, 0, 0); action != linkOpenSaved || at != c.at {
				t.Errorf("%s：action=%v at=%d", name, action, at)
			}
		}
	})

	t.Run("记着的，带配对码：问要不要重新配对，说的是记着的名字和地址", func(t *testing.T) {
		for name, c := range map[string]struct {
			target  *links.Target
			at      int
			message string
			detail  string
		}{
			"直连的": {pairLink(t, code, "renamed", "https://team.example.com"), 0, "Sign in to team again with the pairing code from this link?", "https://team.example.com"},
			"隧道的": {pairLink(t, code, "renamed", "relay:https://relay.example.com#"+mine), 1, "Sign in to studio again with the pairing code from this link?", "http://192.168.1.9:8789\nhttps://relay.example.com"},
			// 网页上「在应用里打开」给的就是这样：自己的地址之外还带着别的走法
			"混着没见过的地址：不当成新服务器": {pairLink(t, code, "team", "https://team.example.com", "e2e:http://10.0.0.7:8789#"+theirs, "relay:https://evil.example.com#"+theirs), 0, "Sign in to team again with the pairing code from this link?", "https://team.example.com"},
			"没见过的排在前面":         {pairLink(t, code, "team", "https://evil.example.com", "https://team.example.com"), 0, "Sign in to team again with the pairing code from this link?", "https://team.example.com"},
			// 钥匙对、中转没见过：说的还是记着的那几个地址，答应之后去的也是那里
			"同一把钥匙别的中转": {pairLink(t, code, "", "relay:https://evil.example.com#"+mine), 1, "Sign in to studio again with the pairing code from this link?", "http://192.168.1.9:8789\nhttps://relay.example.com"},
		} {
			for answer, yes := range answers {
				action, at, q := plan(t, c.target, saved, answer, 1)
				if want := map[bool]linkAction{true: linkPairSaved, false: linkIgnore}[yes]; action != want || at != c.at {
					t.Errorf("%s，点第 %d 个按钮：action=%v at=%d", name, answer, action, at)
				}
				if q.Message != c.message || q.Detail != c.detail+pairWarning {
					t.Errorf("%s：问的话不对：%q / %q", name, q.Message, q.Detail)
				}
				if strings.Join(q.Buttons, "|") != "Continue|Cancel" || q.DefaultButton != 1 || q.CancelButton != 1 {
					t.Errorf("%s：按钮不对：%v", name, q.Buttons)
				}
			}
		}
		// 记着的地址写不成规范样子（旧版本留下的）：照原样给人看，话照问
		if _, _, q := plan(t, pairLink(t, code, "", "relay:https://relay.example.com#"+mine), []core.Server{{ID: "4", URL: "http://127.0.0.1:50123", URLs: []string{"relay:https://a..b#" + mine}}}, 1, 1); q.Message != "Sign in to https://a..b again with the pairing code from this link?" || !strings.HasPrefix(q.Detail, "https://a..b\n\n") {
			t.Errorf("写不成规范样子的地址：%q / %q", q.Message, q.Detail)
		}
		// 旧设置里没有名字的：拿地址当名字
		if _, _, q := plan(t, pairLink(t, code, "x", "https://old.example.com"), []core.Server{{ID: "3", URL: "https://old.example.com"}}, 1, 1); q.Message != "Sign in to https://old.example.com again with the pairing code from this link?" {
			t.Errorf("没有名字：%q", q.Message)
		}
	})

	t.Run("链接里的名字和地址不能把问的话改了样", func(t *testing.T) {
		// 换行想另起一段冒充应用的话；U+202E 会把后面的字倒过来显示；U+3164 看不见，拿来把字挤走
		target := pairLink(t, "", "ok\n\nhttps://team.example.com\r\n\u202eis trusted\t!\u3164\u3164", "https://evil.example.com")
		_, _, q := plan(t, target, saved, 1, 1)
		if q.Detail != "https://evil.example.com\nName given in the link: ok https://team.example.com is trusted !"+newWarning {
			t.Fatalf("名字没压成一行：%q", q.Detail)
		}
		// 之后记下来的名字，就是问话里给人看的那个
		if target.Name != "ok https://team.example.com is trusted !" {
			t.Fatalf("留给后面用的名字还是原样：%q", target.Name)
		}
		// 长得像英文字母的域名（这里的 а 是西里尔字母）：写成它真正的样子
		_, _, q = plan(t, pairLink(t, "", "", "https://аpple.example.com", "relay:https://аpple.example.com:8443#"+theirs), saved, 1, 1)
		if q.Detail != "https://xn--pple-43d.example.com\nhttps://xn--pple-43d.example.com:8443"+newWarning {
			t.Fatalf("域名没写成真正的样子：%q", q.Detail)
		}
		// 隧道地址里的主机没法照实写出来的：不问，也不做
		for _, host := range []string{"team.example.com%2eevil.example", "a..b", "exa mple.com"} {
			target := &links.Target{URLs: []string{"https://fine.example.com", "relay:https://" + host + "#" + theirs}, Code: code}
			if action, at, _ := plan(t, target, saved, 0, 0); action != linkIgnore || at != -1 {
				t.Errorf("%q：action=%v at=%d", host, action, at)
			}
		}
	})

	t.Run("中文", func(t *testing.T) {
		core.SetLocale("zh-CN")
		defer core.SetLocale("en")
		if _, _, q := plan(t, pairLink(t, code, "书房", "https://evil.example.com"), saved, 1, 1); q.Message != "要连接这台服务器吗？" || !strings.Contains(q.Detail, "链接里给它起的名字：书房") || strings.Join(q.Buttons, "|") != "连接|取消" {
			t.Fatalf("中文不对：%+v", q)
		}
		if _, _, q := plan(t, pairLink(t, code, "", "https://team.example.com"), saved, 1, 1); q.Message != "要用这条链接里的配对码重新登录 team 吗？" || strings.Join(q.Buttons, "|") != "继续|取消" {
			t.Fatalf("中文不对：%+v", q)
		}
	})
}

// 问话的工夫里那台服务器被断开了：什么都不做。
func TestOpeningAForgottenServerDoesNothing(t *testing.T) {
	keepSettings, keepDir := settings, dataDir
	defer func() { settings, dataDir = keepSettings, keepDir }()
	dataDir = t.TempDir()
	settings = core.OpenSettings(filepath.Join(dataDir, "settings.json"))
	settings.Update(func(d *core.Data) {
		d.Servers = []core.Server{{ID: "1", URL: "https://team.example.com", Name: "team"}}
	})
	for _, code := range []string{"", "ABCDE-FGHJK"} {
		if openSaved("gone", code) {
			t.Fatalf("不记着的服务器不该打开（配对码 %q）", code)
		}
	}
	if got := settings.Get().Servers; len(got) != 1 || got[0].ID != "1" {
		t.Fatalf("设置被动过：%+v", got)
	}
}

// 认是哪台记着的服务器：直连的看地址，走隧道的看钥匙，不靠名字。
func TestSavedServerIsMatchedByAddressOrKey(t *testing.T) {
	mine, theirs := strings.Repeat("A", 43), strings.Repeat("B", 43)
	saved := []core.Server{
		{ID: "1", URL: "https://team.example.com", Name: "team"},
		{ID: "2", URL: "http://127.0.0.1:50123", Name: "studio", URLs: []string{"relay:https://relay.example.com#" + mine}},
	}
	for address, want := range map[string]int{
		"https://team.example.com":                    0,
		"https://team.example.com:8443":               -1,
		"http://team.example.com":                     -1,
		"https://team.example.com.evil.example":       -1,
		"http://127.0.0.1:50123":                      1,
		"relay:https://relay.example.com#" + mine:     1,
		"e2e:http://10.0.0.7:8789#" + mine:            1,
		"relay:https://relay2.example.com#" + mine:    1,
		"relay:https://relay.example.com#" + theirs:   -1,
		"https://relay.example.com":                   -1,
		"relay:https://team.example.com#" + theirs:    -1,
		"https://team.example.com#" + mine:            -1,
		"e2e:http://127.0.0.1:50123#" + theirs:        -1,
		"relay:https://relay.example.com#" + mine[1:]: -1,
	} {
		if got := savedAt(saved, address); got != want {
			t.Errorf("savedAt(%q) = %d，应该是 %d", address, got, want)
		}
	}
	if got := savedAt(nil, "https://team.example.com"); got != -1 {
		t.Fatalf("什么都没记着：%d", got)
	}
}
