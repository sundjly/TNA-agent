package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/bridge"
	"github.com/sundjly/perimeter-agent/apps/desktop/core"
	"github.com/sundjly/perimeter-agent/apps/desktop/links"
	"github.com/sundjly/perimeter-agent/apps/desktop/tunnel"
)

func itoa(n int) string { return strconv.Itoa(n) }

func portOf(address string) int {
	u, err := url.Parse(address)
	if err != nil {
		return 0
	}
	port, _ := strconv.Atoi(u.Port())
	return port
}

func hostOf(address string) (host, hostname string) {
	u, err := url.Parse(address)
	if err != nil {
		return address, address
	}
	return u.Host, u.Hostname()
}

func newID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	raw[6], raw[8] = raw[6]&0x0f|0x40, raw[8]&0x3f|0x80
	text := hex.EncodeToString(raw)
	return text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}

// ask 弹一个对话框，返回点的是第几个按钮。要在后台协程里叫：它会一直等到人点完。
func ask(parent *mygo.Window, options mygo.MessageOptions) int {
	if parent != nil && !parent.IsDestroyed() && parent.IsVisible() {
		options.Parent = parent
	}
	result, err := mygo.Dialog.Message(options)
	if err != nil {
		return options.CancelButton
	}
	return result.Button
}

func windowOf(id string) *mygo.Window {
	mu.Lock()
	defer mu.Unlock()
	if w := open[id]; w != nil {
		return w.win
	}
	return nil
}

// connectTo 连上一台服务器：挑一个通的地址，开窗口去配对或登录。连不上就用 report 说为什么。
func connectTo(input string, report func(*problem)) {
	target, err := links.ParseTarget(input)
	if err != nil {
		report(&problem{Message: core.T("公网地址必须是 https")})
		return
	}
	if target == nil {
		report(&problem{Message: core.T("这不是有效的地址或配对链接")})
		return
	}
	var tunnels, plain []string
	for _, u := range target.URLs {
		if links.IsTunnel(u) {
			tunnels = append(tunnels, u)
		} else {
			plain = append(plain, u)
		}
	}
	plain = links.Preferred(plain)
	up := make([]bool, len(plain))
	var probing sync.WaitGroup
	for i, u := range plain {
		probing.Go(func() { up[i] = reachable(u, 6*time.Second) })
	}
	probing.Wait()
	direct := ""
	for i, u := range plain {
		if up[i] {
			direct = u
			break
		}
	}
	// 有自己的 https 地址就直接开；不然走加密隧道
	path := direct
	if path == "" && len(tunnels) > 0 {
		client := tunnel.NewClient()
		path = bridge.FindPath(context.Background(), tunnels, client)
		client.Close()
	}
	shown := make([]string, len(target.URLs))
	for i, u := range target.URLs {
		shown[i] = links.Shown(u)
	}
	if path == "" {
		name := target.Name
		if name == "" {
			name, _ = hostOf(shown[0])
		}
		report(&problem{Message: core.T("连不上 {0}", name), Detail: strings.Join(shown, "\n")})
		return
	}
	_, key, _ := strings.Cut(path, "#")
	servers := settings.Get().Servers
	at := slices.IndexFunc(servers, func(s core.Server) bool {
		if direct != "" {
			return s.URL == direct
		}
		return slices.ContainsFunc(s.URLs, func(u string) bool { return strings.HasSuffix(u, "#"+key) })
	})
	var server core.Server
	if at >= 0 {
		server = servers[at]
	} else {
		_, hostname := hostOf(links.Shown(path))
		server = core.Server{ID: newID(), URL: firstNonEmpty(direct, "http://127.0.0.1:0"), Name: firstNonEmpty(target.Name, hostname)}
	}
	if direct == "" {
		server.URLs = tunnels
	}
	if at < 0 {
		settings.Update(func(d *core.Data) { d.Servers = append(d.Servers, server) })
	}
	if direct == "" {
		remember(server.ID, func(s *core.Server) { s.URLs = tunnels })
		server = openBridge(server)
		mu.Lock()
		b := bridges[server.ID]
		mu.Unlock()
		if b != nil {
			b.Update(tunnels)
		}
	}
	creating.Lock()
	mu.Lock()
	opened := open[server.ID]
	mu.Unlock()
	if opened == nil {
		opened = newServerWindow(server)
	}
	creating.Unlock()
	opened.show()
	if target.Code != "" {
		opened.load(links.PairURL(server.URL, target.Code, target.Name))
	} else {
		opened.load(server.URL + "/tna/")
	}
	mu.Lock()
	small := connect
	mu.Unlock()
	if small != nil && !small.win.IsDestroyed() {
		small.win.Destroy()
	}
	rebuildMenus()
}

// chooseSave 弹系统的「存到哪儿」对话框，取消了返回空。端到端测试的构建（automation.go）会换掉它。
var chooseSave = func(options mygo.SaveDialogOptions) string {
	path, _ := mygo.Dialog.Save(options)
	return path
}

// saveTo：页面要下载东西时先问人存到哪儿，取消就不下。
// 不问的话文件悄悄落进「下载」文件夹，人不知道下了没有，连着的服务器想往里放什么也都能放。
func saveTo(e *mygo.DownloadEvent, owner *mygo.Window) {
	path := chooseSave(mygo.SaveDialogOptions{Parent: owner, DefaultPath: e.Path})
	if path == "" {
		e.PreventDefault()
		return
	}
	e.Path = path
}

// chooseFolder 弹系统的选文件夹对话框。端到端测试的构建（automation.go）会换掉它：对话框没法让脚本去点。
var chooseFolder = mygo.Dialog.Open

func pickRepo(owner *mygo.Window) {
	options := mygo.OpenDialogOptions{Title: core.T("选择一个 git 仓库"), Directory: true}
	if owner != nil && !owner.IsDestroyed() && owner.IsVisible() {
		options.Parent = owner
	}
	picked, err := chooseFolder(options)
	if err != nil || len(picked) == 0 || picked[0] == "" {
		return
	}
	addRepo(picked[0])
}

func addRepo(dir string) {
	// 正在换应用的文件：这时登记仓库会把服务又启动起来
	if holdsForSwap(nil) {
		return
	}
	target := serverWindowFor(localID)
	target.show()
	mu.Lock()
	first := target.base == ""
	mu.Unlock()
	if first {
		target.screen(view{Screen: "busy", Title: core.T("正在看看这个仓库和本机的 agent…")})
	}
	if err := local.Add(dir); err != nil {
		if first {
			target.screen(view{Screen: "welcome", Error: problemOf(err)})
			return
		}
		failure := problemOf(err)
		ask(target.win, mygo.MessageOptions{Type: mygo.MessageWarning, Message: failure.Message, Detail: failure.Detail})
		return
	}
	if first {
		target.opening(local.Start)
		return
	}
	target.opening(local.Restart)
	notify(core.T("已添加 {0}", filepath.Base(strings.TrimRight(dir, `/\`))), "", nil)
}

func restartLocal() {
	target := serverWindowFor(localID)
	target.screen(view{Screen: "busy", Title: core.T("正在启动 TNA…")})
	target.opening(local.Restart)
}

// offerSwitch：终端里早就启动着的旧版本，问过人再换，不擅自打断。
func offerSwitch(target *serverWindow, old string) {
	if ask(target.win, mygo.MessageOptions{Type: mygo.MessageQuestion, Message: core.T("后台运行的 TNA 是 {0}，这个应用带的是 {1}", old, bundled()), Detail: core.T("换过去会重启它，没做完的任务会接着做。"), Buttons: []string{core.T("换过去"), core.T("先不换")}, DefaultButton: 0, CancelButton: 1}) == 0 {
		restartLocal()
	}
}

func forget(server core.Server) {
	if ask(windowOf(server.ID), mygo.MessageOptions{Type: mygo.MessageWarning, Message: core.T("要断开 {0} 吗？", server.Name), Detail: core.T("这台电脑会忘掉它的登录。"), Buttons: []string{core.T("断开"), core.T("取消")}, DefaultButton: 1, CancelButton: 1}) != 0 {
		return
	}
	if win := windowOf(server.ID); win != nil {
		win.Destroy()
	}
	if err := mygo.NewSession("server-" + server.ID).ClearData(mygo.SiteDataAll); err != nil {
		logLine("clear session: " + err.Error())
	}
	mu.Lock()
	b := bridges[server.ID]
	delete(bridges, server.ID)
	mu.Unlock()
	if b != nil {
		b.Close()
	}
	settings.Update(func(d *core.Data) {
		d.Servers = slices.DeleteFunc(d.Servers, func(s core.Server) bool { return s.ID == server.ID })
		if d.Last == server.ID {
			d.Last = localID
		}
	})
	rebuildMenus()
	mu.Lock()
	all := allWindows()
	mu.Unlock()
	if !slices.ContainsFunc(all, func(w *serverWindow) bool { return !w.win.IsDestroyed() && w.win.IsVisible() }) {
		serverWindowFor(localID).show()
	}
}

// notify 发一条系统通知；点了它默认打开最近用的窗口。
func notify(title, body string, onClick func()) {
	if !mygo.NotificationsSupported() {
		return
	}
	if onClick == nil {
		onClick = func() {
			if w := current(); w != nil {
				w.show()
			}
		}
	}
	n := mygo.NewNotification(mygo.NotificationOptions{Title: title, Body: body})
	n.OnClick(func() { go onClick() })
	if err := n.Show(); err != nil {
		logLine("notification: " + err.Error())
	}
}

func installCommand() {
	home, _ := os.UserHomeDir()
	shim, err := core.InstallCli(home, nodePath, cliPath, os.Getenv("PATH"))
	if err != nil {
		ask(nil, mygo.MessageOptions{Type: mygo.MessageWarning, Message: core.T("没能装上 tna 命令"), Detail: err.Error() + "\n" + core.T("可以改用 npm i -g tna-cli。")})
		return
	}
	detail := core.T("把 {0} 加进 PATH，新开的终端里就能用。", shim.Dir)
	if shim.OnPath {
		detail = core.T("位置：{0}", shim.File)
	}
	ask(nil, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("tna 命令装好了"), Detail: detail})
}

var recent struct {
	sync.Mutex
	link string
	at   time.Time
}

// openLink 处理 tna:// 深链：去某个页面，或连一台服务器。
func openLink(link string) {
	// 同一条链接可能从两条路同时到（命令行参数和系统的打开事件）
	recent.Lock()
	again := recent.link == link && time.Since(recent.at) < 3*time.Second
	recent.link, recent.at = link, time.Now()
	recent.Unlock()
	if again {
		return
	}
	if hash := links.ParseOpen(link); hash != "" {
		if target := current(); target != nil {
			target.show()
			target.goTo(hash)
		}
		return
	}
	connectTo(link, askTarget)
}

func openLog() { _ = openPath(logFile()) }

// page 去最近用的那个窗口的某个页面。
func page(hash string) func() {
	return func() {
		if target := current(); target != nil {
			target.show()
			target.goTo(hash)
		}
	}
}
