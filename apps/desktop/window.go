package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/bridge"
	"github.com/sundjly/perimeter-agent/apps/desktop/core"
	"github.com/sundjly/perimeter-agent/apps/desktop/links"
	"github.com/sundjly/perimeter-agent/apps/desktop/tunnel"
)

const (
	welcomePage = "/welcome.html"
	background  = "light-dark(#fbfbfa, #161618)"
)

// 交接给编辑器打开工作区用的
var editors = []string{"vscode:", "vscode-insiders:", "cursor:", "windsurf:", "zed:"}

// openable 说一个链接能不能交给系统去开：网页、邮件、几种编辑器。
func openable(link string) bool {
	lower := strings.ToLower(link)
	if strings.HasPrefix(lower, "mailto:") || links.Origin(link) != "" {
		return true
	}
	return slices.ContainsFunc(editors, func(scheme string) bool { return strings.HasPrefix(lower, scheme) })
}

// shellOrigin 是应用自带页面的来源。Windows 上 WebView2 实际从 http://mygo.localhost/ 取页面，
// 但 MyGo 交给 Go 的地址（Page.URL、跳转事件）在三个系统上都换回这一种写法。
const shellOrigin = "mygo://localhost/"

// isShell 说一个地址是不是应用自带的向导页。只认这一种写法：
// 页面自己看到的 http://mygo.localhost/ 到不了 Go 这边，到了的就只是本机 80 端口上随便哪个程序。
func isShell(url string) bool { return strings.HasPrefix(url, shellOrigin) }

// isWelcome 说一次跳转是不是正好去向导页本身（不带参数）。外壳自己装载向导页时，
// Windows 上这一次也可能被报成「页面要跳转」来问；不认它，窗口就停在一张白页上。
// 放行它不多给谁权限：那一页是应用自带的，画什么只听外壳的，不看地址。
func isWelcome(url string) bool { return url == shellOrigin+"welcome.html" }

type problem struct {
	Message string `json:"message"`
	Detail  string `json:"detail"`
}

// view 是向导页要显示的。
type view struct {
	Screen, Title, Detail string
	Error                 *problem
	Ready                 bool
}

func (v view) state(log bool) map[string]any {
	out := map[string]any{"screen": v.Screen, "locale": core.Locale(), "log": log, "strings": core.Strings()}
	if v.Title != "" {
		out["title"] = v.Title
	}
	if v.Detail != "" {
		out["detail"] = v.Detail
	}
	if v.Error != nil {
		out["error"] = v.Error
	}
	if v.Ready {
		out["ready"] = true
	}
	return out
}

func problemOf(err error) *problem {
	var detail string
	if le, ok := err.(*core.LocalError); ok {
		detail = le.Detail
	}
	return &problem{Message: err.Error(), Detail: detail}
}

// serverWindow 是一台服务器的窗口。除 win 之外的字段都由 mu 守着。
type serverWindow struct {
	win    *mygo.Window
	server core.Server

	waiting, working int
	view             view
	// 正连着的服务器的源；显示向导页时为空
	base string
	nav  *links.Navigation
	// 连不上之后隔一会儿再试；换了页面就作废
	probe int
	// 还没连上时记着要去的页面
	hash string
	// 登录完再去的页面
	later     string
	crashedAt time.Time
	learned   bool
	// 到过服务端的页面了：这之后再出现向导页，就是页面自己退回去的
	landed bool
	// 已经叫页面去向导页了（建窗口时、或之后），还在路上：别再叫一遍
	shelling bool
	inbox    chan []byte
	// gone 在窗口关掉时关上。inbox 自己不关：关窗前后要是还有一句话在路上，往关了的通道里送会让整个应用崩掉
	gone chan struct{}
}

// creating 保证一台服务器只开一个窗口。只在后台协程里拿，主线程上的回调不碰它。
var creating sync.Mutex

func (w *serverWindow) name() string {
	mu.Lock()
	defer mu.Unlock()
	return w.nameLocked()
}

func (w *serverWindow) nameLocked() string {
	if w.server.ID == localID {
		return "TNA"
	}
	return w.server.Name + " — TNA"
}

func (w *serverWindow) id() string { return w.server.ID }

func newServerWindow(server core.Server) *serverWindow {
	w := &serverWindow{server: server, view: view{Screen: "busy"}, shelling: true, nav: links.NewNavigation(""), inbox: make(chan []byte, 64), gone: make(chan struct{})}
	title := w.nameLocked()
	w.win = mygo.NewWindow(mygo.WindowOptions{
		Title: title, URL: welcomePage, Width: 1240, Height: 820, MinWidth: 380, MinHeight: 480, Hidden: true,
		BackgroundColor: background, StateKey: "server-" + server.ID,
		Page: mygo.PageOptions{PreloadScript: preload(), Session: mygo.NewSession("server-" + server.ID), BackgroundThrottling: mygo.ThrottlingOff},
	})
	win, page := w.win, w.win.Page()
	if !mac && !windows {
		_ = win.SetIcon(appIcon)
	}
	page.OnPageTitleUpdated(func(e *mygo.TitleEvent) { e.PreventDefault() })
	win.OnClose(func(e *mygo.CloseEvent) {
		// 正在换应用的文件：窗口留着（留着的窗口也拦下这次退出），等装完自己重启
		if holdsForSwap(e) {
			return
		}
		mu.Lock()
		// 什么都没连上时没有要在后台等的东西
		let := quitting || e.Quitting || (w.server.ID == localID && w.base == "" && !mac && len(open) == 1)
		tell := !let && w.base != "" && !settings.Get().ToldBackground
		mu.Unlock()
		if let {
			return
		}
		e.PreventDefault()
		win.Hide()
		if tell {
			go func() {
				settings.Update(func(d *core.Data) { d.ToldBackground = true })
				notify(core.T("TNA 还在后台"), core.T("窗口关了，任务继续做，有事会通知你。要停下来，从图标菜单里退出。"), nil)
			}()
		}
	})
	win.OnClosed(func() {
		mu.Lock()
		w.probe++
		if open[server.ID] == w {
			delete(open, server.ID)
			order = slices.DeleteFunc(order, func(id string) bool { return id == server.ID })
		}
		mu.Unlock()
		close(w.gone)
	})
	win.OnFocus(func() {
		go settings.Update(func(d *core.Data) { d.Last = server.ID })
	})
	win.OnFileDrop(func(e *mygo.FileDropEvent) {
		// 拖进来的是文件夹就当作要添加的仓库；只有本机这个窗口收
		if server.ID != localID {
			return
		}
		for _, path := range e.Paths {
			if info, err := os.Stat(path); err == nil && info.IsDir() {
				go addRepo(path)
				return
			}
		}
	})
	page.OnWillDownload(func(e *mygo.DownloadEvent) { saveTo(e, win) })
	page.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		if openable(req.URL) {
			go openExternal(req.URL)
		}
		return nil
	})
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		// 页面自己的 blob: 是它在存文件（下载走 saveTo）。真跳过去了的话，OnDidNavigate 会把它带回来
		if isWelcome(e.URL) || w.allow(e.URL) || w.ownData(e.URL) {
			return
		}
		e.PreventDefault()
		if openable(e.URL) {
			go openExternal(e.URL)
		}
	})
	page.OnDidNavigate(func(url string) {
		mu.Lock()
		base, landed := w.base, w.landed
		if base != "" && links.Origin(url) == base {
			w.landed = true
		}
		mu.Unlock()
		// 到了服务端的页面之后又回到向导页，只可能是页面自己退了一步历史（界面里有「后退」）：
		// 那一页停在「正在连接」上，不能把人留在那儿
		if isShell(url) && landed && base != "" {
			mu.Lock()
			w.shelling = false
			mu.Unlock()
			go func() { _ = page.LoadURL(base + "/tna/") }()
			return
		}
		// 服务端的跳转不一定先问过：落到了不该在的地方就回去
		if isShell(url) || url == "" || url == "about:blank" || w.allow(url) {
			return
		}
		logLine("left the server: " + links.Origin(url))
		go func() {
			if base == "" {
				_ = page.LoadURL(welcomePage)
			} else {
				_ = page.LoadURL(base + "/tna/")
			}
		}()
	})
	page.OnDidFinishLoad(func() { go w.arrived() })
	page.OnDidFailLoad(func(e *mygo.LoadError) {
		mu.Lock()
		base := w.base
		mu.Unlock()
		// 只管正连着的那台：向导页、被下一次跳转顶掉的那次都不算
		if base == "" || links.Origin(e.URL) != base || canceled(e) {
			return
		}
		go w.unreachable(e.Description)
	})
	page.OnRenderProcessGone(func(reason string) {
		logLine("page gone: " + reason)
		mu.Lock()
		skip := quitting || time.Since(w.crashedAt) < time.Minute
		if !skip {
			w.crashedAt = time.Now()
		}
		mu.Unlock()
		if !skip {
			go page.Reload()
		}
	})
	// 只给这台服务器的页面开它用得到的权限
	page.SetPermissionHandler(func(req mygo.PermissionRequest) bool {
		mu.Lock()
		base := w.base
		mu.Unlock()
		if base == "" || links.Origin(req.Origin) != base {
			return false
		}
		for _, permission := range req.Permissions {
			if permission != mygo.PermissionNotifications {
				return false
			}
		}
		return true
	})
	page.OnContextMenu(contextMenu)
	page.OnConsoleMessage(func(m mygo.ConsoleMessage) {
		if raw, ok := hostMessage(m); ok {
			select {
			case w.inbox <- raw:
			default:
				// 页面说得比这边听得快：丢掉，下一条状态会补上
			}
		}
	})
	go func() {
		for {
			select {
			case raw := <-w.inbox:
				w.heard(raw)
			case <-w.gone:
				return
			}
		}
	}()
	mu.Lock()
	open[server.ID] = w
	order = append(order, server.ID)
	mu.Unlock()
	return w
}

// canceled 说这次失败是不是只因为被另一次跳转顶掉了。
func canceled(e *mygo.LoadError) bool {
	text := strings.ToLower(e.Description)
	// WebKit 的 302（NSURLErrorCancelled 是 -999）、Chromium 的 ERR_ABORTED
	return e.Code == -999 || e.Code == -3 || strings.Contains(text, "cancel") || strings.Contains(text, "interrupted") || strings.Contains(text, "aborted")
}

func (w *serverWindow) allow(url string) bool {
	mu.Lock()
	defer mu.Unlock()
	return w.nav.Allow(url)
}

func (w *serverWindow) ownData(url string) bool {
	mu.Lock()
	defer mu.Unlock()
	return w.nav.OwnData(url)
}

func (w *serverWindow) show() {
	win := w.win
	if win.IsDestroyed() {
		return
	}
	if win.IsMinimized() {
		win.Restore()
	}
	win.Show()
	win.Focus()
	if mac {
		mygo.App.Focus()
	}
	id := w.id()
	settings.Update(func(d *core.Data) { d.Last = id })
}

// screen 切到应用自带的向导页。
func (w *serverWindow) screen(v view) {
	mu.Lock()
	w.probe++
	w.landed = false
	w.view = v
	if v.Screen != "busy" {
		w.base = ""
		w.nav = links.NewNavigation("")
	}
	state := v.state(w.server.ID == localID)
	asked := w.shelling
	w.shelling = true
	mu.Unlock()
	if w.win.IsDestroyed() {
		return
	}
	page := w.win.Page()
	if isShell(page.URL()) {
		_ = shellState.Emit(w.win, state)
		return
	}
	// 向导页还在路上：它到了会自己来问现在该画什么
	if !asked {
		_ = page.LoadURL(welcomePage)
	}
}

func (w *serverWindow) state() map[string]any {
	mu.Lock()
	defer mu.Unlock()
	return w.view.state(w.server.ID == localID)
}

func (w *serverWindow) load(url string) {
	origin := links.Origin(url)
	mu.Lock()
	w.probe++
	w.landed = false
	w.shelling = false
	w.base = origin
	w.nav = links.NewNavigation(origin)
	// 放行这一次自己发起的跳转（要是它正好是公司账号登录那一程）
	w.nav.Allow(url)
	mu.Unlock()
	if w.win.IsDestroyed() {
		return
	}
	// 失败由 OnDidFailLoad 接手
	_ = w.win.Page().LoadURL(url)
}

// goTo 去某个页面；还没连上就记着，连上后再去。
func (w *serverWindow) goTo(hash string) {
	mu.Lock()
	base := w.base
	mu.Unlock()
	if w.win.IsDestroyed() {
		return
	}
	page := w.win.Page()
	if base == "" || !strings.HasPrefix(page.URL(), base) {
		mu.Lock()
		w.hash = hash
		mu.Unlock()
		return
	}
	quoted, _ := json.Marshal(hash)
	_, _ = page.Eval("location.hash = " + string(quoted))
}

// connect 打开服务器的首页，或启动本机服务后带着登录信息打开。
func (w *serverWindow) connect() {
	mu.Lock()
	hash := w.hash
	w.hash = ""
	server := w.server
	mu.Unlock()
	if server.ID != localID {
		server = openBridge(server)
		w.load(server.URL + "/tna/" + hash)
		return
	}
	w.screen(view{Screen: "busy", Title: core.T("正在启动 TNA…")})
	if hash != "" {
		mu.Lock()
		w.later = hash
		mu.Unlock()
	}
	w.opening(local.Start)
}

// arrived 在页面载入完时叫。登录完、页面自己把 #login 换掉之后，才能去别的页面。
func (w *serverWindow) arrived() {
	mu.Lock()
	base, later := w.base, w.later
	mu.Unlock()
	if w.win.IsDestroyed() {
		return
	}
	page := w.win.Page()
	if later == "" || base == "" || !strings.HasPrefix(page.URL(), base) {
		return
	}
	mu.Lock()
	w.later = ""
	mu.Unlock()
	quoted, _ := json.Marshal(later)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, _ = page.EvalContext(ctx, `await new Promise((done) => { const check = () => (location.hash.includes("login=") ? setTimeout(check, 50) : done()); check(); }); location.hash = `+string(quoted))
}

// opening：work 返回启动好的服务就打开；返回 nil 说明还没有配置。
func (w *serverWindow) opening(work func() (*core.Run, error)) {
	run, err := work()
	if err != nil {
		le, _ := err.(*core.LocalError)
		// 从没在本机用过的人可能只想连别处：先给两个选择，选了本机再说缺什么
		if le != nil && le.Setup && !settings.Get().LocalUsed {
			w.screen(view{Screen: "welcome"})
			return
		}
		detail := ""
		if le != nil {
			detail = le.Detail
		}
		logLine(err.Error() + "\n" + detail)
		w.screen(view{Screen: "error", Title: err.Error(), Detail: detail})
		return
	}
	if run == nil {
		w.screen(view{Screen: "welcome"})
		return
	}
	settings.Update(func(d *core.Data) { d.LocalUsed = true })
	w.load(run.Link)
	if run.Outdated != "" && core.Newer(bundled(), run.Outdated) {
		go offerSwitch(w, run.Outdated)
	}
}

func (w *serverWindow) unreachable(reason string) {
	mu.Lock()
	base, server := w.base, w.server
	mu.Unlock()
	mu.Lock()
	w.waiting, w.working = 0, 0
	mu.Unlock()
	refresh()
	name := "TNA"
	if server.ID != localID {
		name = server.Name
	}
	detail := strings.TrimSpace(base + " " + reason)
	if len(server.URLs) > 0 {
		shown := make([]string, len(server.URLs))
		for i, u := range server.URLs {
			shown[i] = links.Shown(u)
		}
		detail = strings.Join(shown, "\n")
	}
	w.screen(view{Screen: "error", Title: core.T("连不上 {0}", name), Detail: detail})
	// 笔记本合盖、换网都会断；隔一会儿自己再试，不用人来点
	mu.Lock()
	generation := w.probe
	mu.Unlock()
	target := firstNonEmpty(server.URL, base)
	go func() {
		for {
			time.Sleep(retry)
			mu.Lock()
			stale := w.probe != generation || w.view.Screen != "error"
			mu.Unlock()
			if stale || w.win.IsDestroyed() {
				return
			}
			if reachable(target, 5*time.Second) {
				w.connect()
				return
			}
		}
	}()
}

// reachable 问一句 /auth/config：不带任何凭据，只看那台服务器在不在。
func reachable(base string, within time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/auth/config", nil)
	if err != nil {
		return false
	}
	res, err := probeClient.Do(req)
	if err != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode >= 200 && res.StatusCode < 300
}

// 不跟着跳转走：跳去别处的不算这台服务器在
var probeClient = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// learn：电脑换了网段、装了中转，趁连着时把新地址记下来。
func (w *serverWindow) learn() {
	mu.Lock()
	skip := len(w.server.URLs) == 0 || w.learned || w.base == ""
	if !skip {
		w.learned = true
	}
	id := w.server.ID
	mu.Unlock()
	if skip || w.win.IsDestroyed() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	// 由页面自己去问：它带着登录的 cookie，外壳不碰
	got, err := w.win.Page().EvalContext(ctx, `const r = await fetch("/api/v1/remote"); return r.ok ? (await r.json()).addresses ?? [] : null`)
	list, ok := got.([]any)
	if err != nil || !ok {
		mu.Lock()
		w.learned = false
		mu.Unlock()
		return
	}
	var offered []string
	for _, item := range list {
		if text, ok := item.(string); ok {
			offered = append(offered, text)
		}
	}
	mu.Lock()
	urls := sameComputer(w.server.URLs, offered)
	mu.Unlock()
	if len(urls) == 0 {
		return
	}
	remember(id, func(s *core.Server) { s.URLs = urls })
	mu.Lock()
	b := bridges[id]
	mu.Unlock()
	if b != nil {
		b.Update(urls)
	}
}

// sameComputer 从页面报来的地址里只留下和已经记着的是同一把钥匙的隧道地址。
// 地址是页面里的脚本报的：万一页面被人动了手脚，它也只能换路，换不了钥匙，转发的东西到不了别人手里。
func sameComputer(known, offered []string) []string {
	keys := map[string]bool{}
	for _, address := range known {
		if key := links.TunnelKey(address); key != "" {
			keys[key] = true
		}
	}
	var out []string
	for _, address := range offered {
		if key := links.TunnelKey(address); key != "" && keys[key] && !slices.Contains(out, address) {
			out = append(out, address)
		}
	}
	return out
}

func (w *serverWindow) retry() {
	mu.Lock()
	failed := w.view.Screen == "error"
	mu.Unlock()
	if failed {
		w.connect()
	}
}

// ───────────────────────────── 哪个窗口 ─────────────────────────────

func allWindows() []*serverWindow {
	out := make([]*serverWindow, 0, len(order))
	for _, id := range order {
		out = append(out, open[id])
	}
	return out
}

// serverWindowFor 找到这台服务器的窗口，没有就开一个并连上。不认识的 id 返回 nil。
func serverWindowFor(id string) *serverWindow {
	creating.Lock()
	defer creating.Unlock()
	mu.Lock()
	known := open[id]
	mu.Unlock()
	if known != nil || id == "" {
		return known
	}
	server := core.Server{ID: localID, Name: core.T("这台电脑")}
	if id != localID {
		at := slices.IndexFunc(settings.Get().Servers, func(s core.Server) bool { return s.ID == id })
		if at < 0 {
			return nil
		}
		server = settings.Get().Servers[at]
	}
	opened := newServerWindow(server)
	go opened.connect()
	return opened
}

// current 是最近用的那个窗口。
func current() *serverWindow {
	mu.Lock()
	all := allWindows()
	ready := settings != nil
	mu.Unlock()
	if !ready {
		return nil
	}
	for _, w := range all {
		if !w.win.IsDestroyed() && w.win.IsFocused() {
			return w
		}
	}
	if w := serverWindowFor(settings.Get().Last); w != nil {
		return w
	}
	if len(all) > 0 {
		return all[0]
	}
	return serverWindowFor(localID)
}

// ───────────────────────────── 记住服务器、本机转发 ─────────────────────────────

// remember 改一台服务器记着的东西，窗口里那份和设置里那份一起改。
func remember(id string, change func(s *core.Server)) {
	mu.Lock()
	if w := open[id]; w != nil {
		change(&w.server)
	}
	mu.Unlock()
	settings.Update(func(d *core.Data) {
		for i := range d.Servers {
			if d.Servers[i].ID == id {
				change(&d.Servers[i])
			}
		}
	})
}

// openBridge 打开这台服务器的本机转发，并记住端口。不走隧道的原样返回。
func openBridge(server core.Server) core.Server {
	if len(server.URLs) == 0 {
		return server
	}
	creating.Lock()
	defer creating.Unlock()
	mu.Lock()
	known := bridges[server.ID]
	mu.Unlock()
	if known != nil {
		return server
	}
	opened := bridge.New(server.URLs, tunnel.NewClient())
	port, err := opened.Listen(portOf(server.URL))
	if err != nil {
		logLine("bridge: " + err.Error())
		return server
	}
	mu.Lock()
	bridges[server.ID] = opened
	mu.Unlock()
	server.URL = "http://127.0.0.1:" + itoa(port)
	remember(server.ID, func(s *core.Server) { s.URL = server.URL })
	return server
}

// ───────────────────────────── 「连接别的 TNA」小窗 ─────────────────────────────

type connectWindow struct {
	win  *mygo.Window
	view view
}

// askTarget 单独开一个小窗问地址；failure 不为 nil 时带着上一次的错。
func askTarget(failure *problem) {
	creating.Lock()
	defer creating.Unlock()
	mu.Lock()
	known := connect
	mu.Unlock()
	if known != nil && !known.win.IsDestroyed() {
		mu.Lock()
		known.view = view{Screen: "connect", Error: failure}
		state := known.view.state(false)
		mu.Unlock()
		_ = shellState.Emit(known.win, state)
		known.win.Show()
		known.win.Focus()
		return
	}
	c := &connectWindow{view: view{Screen: "connect", Error: failure}}
	c.win = mygo.NewWindow(mygo.WindowOptions{
		Title: strings.ReplaceAll(core.T("连接别的 TNA…"), "…", ""), URL: welcomePage, Width: 560, Height: 420,
		DisableResize: true, DisableMinimize: true, DisableMaximize: true, AutoHideMenuBar: true, BackgroundColor: background,
	})
	if !mac && !windows {
		_ = c.win.SetIcon(appIcon)
	}
	page := c.win.Page()
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if !isWelcome(e.URL) {
			e.PreventDefault()
		}
	})
	page.SetWindowOpenHandler(func(mygo.WindowOpenRequest) *mygo.WindowOptions { return nil })
	page.OnPageTitleUpdated(func(e *mygo.TitleEvent) { e.PreventDefault() })
	page.SetPermissionHandler(func(mygo.PermissionRequest) bool { return false })
	page.OnContextMenu(contextMenu)
	c.win.OnClosed(func() {
		mu.Lock()
		if connect == c {
			connect = nil
		}
		mu.Unlock()
	})
	mu.Lock()
	connect = c
	mu.Unlock()
}
