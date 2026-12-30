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
	"unicode"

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

// readTarget 认出一条地址或配对链接；认不出就用 report 说为什么，返回 nil。
func readTarget(input string, report func(*problem)) *links.Target {
	target, err := links.ParseTarget(input)
	if err != nil {
		report(&problem{Message: core.T("公网地址必须是 https")})
		return nil
	}
	if target == nil {
		report(&problem{Message: core.T("这不是有效的地址或配对链接")})
	}
	return target
}

// connectTo 连上人自己在应用里填的地址或配对链接。连不上就用 report 说为什么。
// 系统递进来的 tna:// 链接不走这里，走 openLink：那一条路要先问人。
func connectTo(input string, report func(*problem)) {
	if target := readTarget(input, report); target != nil {
		connectTarget(target, report)
	}
}

// savedAt 说一个通了的地址是记着的第几台服务器：直连的看地址，走隧道的看钥匙（同一把钥匙就是同一台电脑）。都不是就返回 -1。
func savedAt(servers []core.Server, address string) int {
	if key := links.TunnelKey(address); key != "" {
		return slices.IndexFunc(servers, func(s core.Server) bool {
			return slices.ContainsFunc(s.URLs, func(u string) bool { return links.TunnelKey(u) == key })
		})
	}
	return slices.IndexFunc(servers, func(s core.Server) bool { return s.URL == address })
}

// connectTarget 挑一个通的地址，记下这台服务器，开窗口去配对或登录。连不上就用 report 说为什么。
// 走到这里的都是人答应过的：自己在应用里填的，或者 openLink 问过的。
func connectTarget(target *links.Target, report func(*problem)) {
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
	servers := settings.Get().Servers
	at := savedAt(servers, path)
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
	opened := windowOn(server)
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

// windowOn 找到这台服务器的窗口，没有就开一个。和 serverWindowFor 不一样的是它不自己去连：去哪一页由叫它的人定。
func windowOn(server core.Server) *serverWindow {
	creating.Lock()
	defer creating.Unlock()
	mu.Lock()
	opened := open[server.ID]
	mu.Unlock()
	if opened == nil {
		opened = newServerWindow(server)
	}
	return opened
}

// openSaved 把一台记着的服务器的窗口带到前面：code 不为空就去配对页，不然回它的首页。
// 走的是它自己记着的地址。问话的工夫里它被断开了，就什么都不做，返回 false。
func openSaved(id, code string) bool {
	servers := settings.Get().Servers
	at := slices.IndexFunc(servers, func(s core.Server) bool { return s.ID == id })
	if at < 0 {
		logLine("link: the server is no longer saved")
		return false
	}
	server := openBridge(servers[at])
	opened := windowOn(server)
	opened.show()
	if code != "" {
		opened.load(links.PairURL(server.URL, code, server.Name))
	} else {
		opened.load(server.URL + "/tna/")
	}
	return true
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

// linkAction 是一条外面来的配对链接问过人之后要做的事。
type linkAction int

const (
	// 人没答应，或者链接里的地址没法照实给人看：什么都不做
	linkIgnore linkAction = iota
	// 指着记着的服务器，不带配对码：打开它的窗口，不用问
	linkOpenSaved
	// 指着记着的服务器，带着配对码，人答应了：把它的窗口带去配对页
	linkPairSaved
	// 没连过的服务器，人答应了：探测、记下、开窗口
	linkConnectNew
)

// blank 是看不见、却不算空白也不算排版字符的那几个：拿来垫在名字里，能把后面的字挤走。
const blank = "\u115f\u1160\u2800\u3164\uffa0"

// oneLine 把链接里带来的字压成一行：换行、控制字符换成空格，看不见的字符（包括能把文字倒过来写的那些）去掉。
func oneLine(text string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		switch {
		case unicode.Is(unicode.Cf, r) || strings.ContainsRune(blank, r):
			return -1
		case unicode.IsControl(r) || unicode.IsSpace(r):
			return ' '
		}
		return r
	}, text)), " ")
}

// shownOrigin 是给人核对的写法：不带钥匙，非英文的域名写成它真正的样子（xn--…），免得长得像别的字母。
// 写不成这样的地址返回空。
func shownOrigin(address string) string { return links.Origin(links.Shown(address)) }

// planLink 决定一条外面来的配对链接怎么办，该问的先问。返回要做的事，和它指的是记着的第几台服务器（没连过的是 -1）。
//
// 链接里只要有一个地址是记着的某台服务器的（直连的看地址，走隧道的看钥匙），这条链接说的就是那一台：
// 用的是它自己记着的地址，链接里别的地址不看、不记。这样一条链接没法借着认识的地址，把人带到不认识的地方去。
// 没有一个地址见过的，才是新服务器。
//
// ask 弹出问话，返回点的是第几个按钮：第 0 个是答应，其余（包括关掉对话框）都算没答应。
// 问的话里只有地址和名字是链接给的，其余都是应用自己的。链接里的名字在这里压成一行（oneLine）：
// 之后记下来、显示出来的，和问话里给人看的是同一个。
func planLink(target *links.Target, servers []core.Server, ask func(mygo.MessageOptions) int) (linkAction, int) {
	target.Name = oneLine(target.Name)
	at := -1
	for _, address := range target.URLs {
		if at = savedAt(servers, address); at >= 0 {
			break
		}
	}
	if at >= 0 && target.Code == "" {
		return linkOpenSaved, at
	}
	// 回车落在「取消」上：这句话不是人自己要来的
	options := mygo.MessageOptions{Type: mygo.MessageQuestion, DefaultButton: 1, CancelButton: 1}
	var lines []string
	list := func(shown string) {
		if !slices.Contains(lines, shown) {
			lines = append(lines, shown)
		}
	}
	agreed := linkConnectNew
	if at >= 0 {
		agreed = linkPairSaved
		// 给人看的是这台服务器自己记着的地址：答应之后去的就是那里
		saved := servers[at].URLs
		if len(saved) == 0 {
			saved = []string{servers[at].URL}
		}
		for _, address := range saved {
			// 记着的地址是人自己连过的：写不成规范样子的也照原样给人看
			list(firstNonEmpty(shownOrigin(address), links.Shown(address)))
		}
		options.Message = core.T("要用这条链接里的配对码重新登录 {0} 吗？", firstNonEmpty(oneLine(servers[at].Name), strings.Join(lines, " ")))
		lines = append(lines, "", core.T("这条链接是从别的程序点开的。继续的话，这台服务器的窗口会离开现在的页面去配对；配对码要是别人给的，登录进去的就是别人的身份。不是你自己要的就取消。"))
		options.Buttons = []string{core.T("继续"), core.T("取消")}
	} else {
		for _, address := range target.URLs {
			shown := shownOrigin(address)
			if shown == "" {
				logLine("link: ignored, it has an address that can't be shown faithfully")
				return linkIgnore, -1
			}
			list(shown)
		}
		options.Message = core.T("要连接这台服务器吗？")
		if name := target.Name; name != "" {
			lines = append(lines, core.T("链接里给它起的名字：{0}", name))
		}
		lines = append(lines, "", core.T("这条链接是从别的程序点开的。连上以后，这台服务器每次启动都会在后台打开，可以给你发通知。不认识这个地址就取消。"))
		options.Buttons = []string{core.T("连接"), core.T("取消")}
	}
	options.Detail = strings.Join(lines, "\n")
	if ask(options) != 0 {
		return linkIgnore, at
	}
	return agreed, at
}

// askAboutLink 弹出 planLink 要问的那句话。端到端测试的构建（automation.go）会换掉它：系统的对话框脚本点不了。
var askAboutLink = func(options mygo.MessageOptions) int {
	// 链接是从别的程序点过来的，应用多半在后面
	mygo.App.Focus()
	return ask(nil, options)
}

// confirming 保证同一时刻只问一条链接：网页可以连着发很多条，不能让对话框叠起来。
var confirming sync.Mutex

// openLink 处理系统递进来的 tna:// 深链：去某个页面，或连一台服务器。链接谁都能造，网页、文档里点一下就到这里，
// 所以连没连过的服务器、带着配对码去重新配对，都先问人（planLink）。什么都没做（人没答应、这条没处理）返回 false。
func openLink(link string) bool {
	// 同一条链接可能从两条路同时到（命令行参数和系统的打开事件）
	recent.Lock()
	again := recent.link == link && time.Since(recent.at) < 3*time.Second
	recent.link, recent.at = link, time.Now()
	recent.Unlock()
	if again {
		return false
	}
	if hash := links.ParseOpen(link); hash != "" {
		if target := current(); target != nil {
			target.show()
			target.goTo(hash)
		}
		return true
	}
	target := readTarget(link, askTarget)
	if target == nil {
		return true
	}
	if !confirming.TryLock() {
		logLine("link: ignored, an earlier one is still waiting for an answer")
		return false
	}
	servers := settings.Get().Servers
	action, at := planLink(target, servers, askAboutLink)
	confirming.Unlock()
	switch action {
	case linkOpenSaved:
		return openSaved(servers[at].ID, "")
	case linkPairSaved:
		return openSaved(servers[at].ID, target.Code)
	case linkConnectNew:
		connectTarget(target, askTarget)
		return true
	}
	return false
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
