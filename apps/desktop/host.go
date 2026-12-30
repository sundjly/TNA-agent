package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/core"
	"github.com/sundjly/perimeter-agent/apps/desktop/links"
)

// 页面和外壳之间有两条通道，信任程度不一样：
//
//  1. 应用自带的向导页（src/ui）可以调 Shell 的两个方法，外壳把状态推给它。
//  2. 服务器的网页只拿到一个往外说话的 tnaHost：它调不了外壳的任何方法，只能说「有几件事在等」之类的话，
//     外壳按来源核对后自己决定怎么做，不认识的一律忽略。
//
// 第二条通道借的是控制台：tnaHost.tell 把消息写成一行 console.debug，外壳在 OnConsoleMessage 里收。
// 这样不必把服务器的源加进可信名单（那会让它能调 Shell）。

const hostPrefix = "tna-host:"

// 约定的平台名沿用网页那边已经在用的（web/tna/pair.js）
var hostPlatform = map[string]string{"darwin": "darwin", "windows": "win32", "linux": "linux"}[runtime.GOOS]

// preload 在每个页面自己的脚本之前跑。只在服务器的网页里动手：放一个 tnaHost，
// 再把网页通知换成经外壳发的系统通知（系统自带的网页引擎对网页通知的支持各不相同）。
func preload() string {
	return `(() => {
	if (!/^https?:$/.test(location.protocol) || location.hostname === "mygo.localhost" || window.top !== window) return;
	const say = console.debug.bind(console);
	const tell = (message) => {
		let binary = "";
		for (const byte of new TextEncoder().encode(String(message))) binary += String.fromCharCode(byte);
		say("` + hostPrefix + `" + btoa(binary));
	};
	Object.defineProperty(window, "tnaHost", { value: Object.freeze({ kind: "desktop", platform: "` + hostPlatform + `", tell }) });
	const shown = new Map();
	let count = 0;
	class HostNotification extends EventTarget {
		static get permission() { return "granted"; }
		static requestPermission() { return Promise.resolve("granted"); }
		constructor(title, options = {}) {
			super();
			// 外壳一次只收得下十几 KB：在这里就截短，不然整条通知会丢
			this.title = String(title).slice(0, 200);
			this.body = String(options?.body ?? "").slice(0, 500);
			this.tag = String(options?.tag ?? "").slice(0, 100);
			this.onclick = null;
			this.id = ++count;
			shown.set(this.id, this);
			if (shown.size > 50) shown.delete(shown.keys().next().value);
			tell(JSON.stringify({ type: "notify", id: this.id, title: this.title, body: this.body, tag: this.tag }));
		}
		close() { shown.delete(this.id); }
	}
	Object.defineProperty(window, "Notification", { value: HostNotification, configurable: true, writable: true });
	window.addEventListener("tna-host-notified", (event) => {
		const note = shown.get(event.detail);
		if (!note) return;
		const click = new Event("click");
		note.dispatchEvent(click);
		if (typeof note.onclick === "function") note.onclick(click);
	});
})();`
}

// hostMessage 从一行控制台输出里认出页面说的话。
func hostMessage(m mygo.ConsoleMessage) ([]byte, bool) {
	// MyGo 把一行控制台输出截在 16 KiB：更长的到这里已经不完整了
	if m.Level != mygo.ConsoleDebug || !strings.HasPrefix(m.Text, hostPrefix) || len(m.Text) > 16*1024 {
		return nil, false
	}
	raw, err := base64.StdEncoding.DecodeString(m.Text[len(hostPrefix):])
	return raw, err == nil
}

// note 是页面说的一句话。
type note struct {
	Type    string `json:"type"`
	Count   any    `json:"count"`
	Working any    `json:"working"`
	ID      any    `json:"id"`
	Title   string `json:"title"`
	Body    string `json:"body"`
}

// count 只认正整数。
func count(value any) int {
	n, ok := value.(float64)
	if !ok || n <= 0 || n != float64(int(n)) || n > 1<<30 {
		return 0
	}
	return int(n)
}

// heard 收到页面说的话：只听正连着的那台服务器的页面的。
func (w *serverWindow) heard(raw []byte) {
	if w.win.IsDestroyed() {
		return
	}
	mu.Lock()
	base := w.base
	mu.Unlock()
	if base == "" || links.Origin(w.win.Page().URL()) != base {
		return
	}
	var said note
	// 不是约定的格式就不理
	if json.Unmarshal(raw, &said) == nil {
		w.tell(said)
	}
}

// tell 按页面说的做；不认识的一律忽略。
func (w *serverWindow) tell(said note) {
	switch said.Type {
	case "waiting":
		mu.Lock()
		w.waiting, w.working = count(said.Count), count(said.Working)
		mu.Unlock()
		refresh()
		go w.learn()
	case "show":
		w.show()
	case "signed-out":
		if w.id() == localID {
			go w.opening(local.Start)
		}
	case "notify":
		id := count(said.ID)
		title := clip(said.Title, 200)
		if id == 0 || title == "" {
			return
		}
		notify(title, clip(said.Body, 500), func() {
			w.show()
			_, _ = w.win.Page().Eval(`window.dispatchEvent(new CustomEvent("tna-host-notified", { detail: ` + strconv.Itoa(id) + ` }))`)
		})
	}
}

func clip(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit])
}

// ───────────────────────────── 向导页能调的 ─────────────────────────────

var shellState = mygo.NewEvent[map[string]any]("shell-state")

// Shell 是向导页能调的全部。每次调用都先过 onlyShell：不是向导页发的进不来。
type Shell struct{}

var errNotShell = errors.New("not allowed")

func bindShell() {
	mygo.Bind(Shell{})
	mygo.Intercept(onlyShell)
}

// onlyShell 把 Shell 的方法只留给应用自带的向导页。
// 正式构建里服务器的网页本来就调不了任何方法；开发构建里回环地址默认可信，所以这里再守一道。
func onlyShell(ctx context.Context, call mygo.CallInfo, next func(context.Context) (any, error)) (any, error) {
	if strings.HasPrefix(call.Method, "Shell.") {
		page := mygo.CallerPage(ctx)
		if page == nil || !isShell(page.URL()) {
			return nil, errNotShell
		}
	}
	return next(ctx)
}

// owner 找出向导页归谁：某台服务器的窗口，或「连接」小窗。
func owner(ctx context.Context) (*serverWindow, *connectWindow) {
	win := mygo.CallerWindow(ctx)
	if win == nil {
		return nil, nil
	}
	mu.Lock()
	defer mu.Unlock()
	for _, w := range open {
		if w.win == win {
			return w, nil
		}
	}
	if connect != nil && connect.win == win {
		return nil, connect
	}
	return nil, nil
}

// State 是这个窗口的向导页现在该画什么。
func (Shell) State(ctx context.Context) map[string]any {
	w, small := owner(ctx)
	// 页面可能比外壳快一步：窗口刚建好、还没登记上它就来问了。等一等，别让它画出一张白页
	for wait := 0; w == nil && small == nil && wait < 100 && ctx.Err() == nil; wait++ {
		time.Sleep(20 * time.Millisecond)
		w, small = owner(ctx)
	}
	switch {
	case w != nil:
		return w.state()
	case small != nil:
		mu.Lock()
		defer mu.Unlock()
		return small.view.state(false)
	}
	return nil
}

var providerName = regexp.MustCompile(`^[a-z]+$`)

// Act 是人在向导页上点的：connect、key、pick、retry、log。
func (Shell) Act(ctx context.Context, name string, value any) {
	w, small := owner(ctx)
	if w == nil && small == nil {
		return
	}
	report := func(failure *problem) {
		if w != nil {
			w.screen(view{Screen: "welcome", Error: failure})
			return
		}
		mu.Lock()
		small.view = view{Screen: "connect", Error: failure}
		state := small.view.state(false)
		mu.Unlock()
		_ = shellState.Emit(small.win, state)
	}
	isLocal := w != nil && w.id() == localID
	switch name {
	case "connect":
		target, ok := value.(string)
		if !ok {
			return
		}
		if w != nil {
			w.screen(view{Screen: "busy", Title: core.T("正在连接…")})
		}
		go func() {
			connectTo(target, report)
			// 本机这个窗口只是用来连别处的，收起来
			if !isLocal {
				return
			}
			mu.Lock()
			busy := w.view.Screen == "busy"
			mu.Unlock()
			if busy {
				w.screen(view{Screen: "welcome"})
				w.win.Hide()
			}
		}()
	case "key":
		fields, _ := value.(map[string]any)
		provider, _ := fields["provider"].(string)
		key, ok := fields["key"].(string)
		if !isLocal || !ok || !providerName.MatchString(provider) {
			return
		}
		w.screen(view{Screen: "busy", Title: core.T("正在用它问模型一句话…")})
		go func() {
			if err := local.Key(provider, key); err != nil {
				w.screen(view{Screen: "welcome", Error: problemOf(err)})
				return
			}
			w.screen(view{Screen: "welcome", Ready: true})
		}()
	case "pick":
		if isLocal {
			go pickRepo(w.win)
		}
	case "retry":
		if w != nil {
			go w.connect()
		}
	case "log":
		go openLog()
	}
}
