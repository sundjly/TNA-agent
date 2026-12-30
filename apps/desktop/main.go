// TNA 桌面应用。界面就是服务器给的网页；这里负责网页做不到的：起停本机服务、多台服务器各开一个窗口、
// 托盘与角标、关窗后继续提醒、菜单、深链、开机启动、自动更新。
//
// 窗口用的是系统自带的网页引擎（github.com/egoist/mygo），不带浏览器内核。几个文件各管一块：
// window.go 窗口，actions.go 人能做的事，menus.go 菜单托盘角标，host.go 页面与外壳之间的两条通道，
// updater.go 更新。不碰窗口的逻辑在 core、links、bridge、tunnel 四个包里，各有自己的测试。
package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/bridge"
	"github.com/sundjly/perimeter-agent/apps/desktop/core"
)

//go:embed src/ui
var ui embed.FS

//go:embed assets/tray.png
var trayIcon []byte

//go:embed assets/trayTemplate@2x.png
var trayTemplate []byte

//go:embed assets/icon.png
var appIcon []byte

const (
	docs    = "https://github.com/sundjly/perimeter-agent/blob/main/docs/tna/README.md"
	website = "https://github.com/sundjly/perimeter-agent"
	localID = "local"
	retry   = 10 * time.Second
	mac     = runtime.GOOS == "darwin"
	windows = runtime.GOOS == "windows"
)

// 整个应用的状态。mu 只在读写这些字段时拿着，绝不拿着它去调界面库：
// 界面库的调用要等主线程，主线程上的回调又可能在等 mu。
var (
	mu       sync.Mutex
	settings *core.Settings
	local    *core.LocalServer
	updates  *updater
	tray     *mygo.Tray
	quitting bool
	awake    func()
	// 服务器 id → 窗口；order 是打开的先后
	open  = map[string]*serverWindow{}
	order []string
	// 服务器 id → 本机转发：经加密隧道连的那些
	bridges = map[string]*bridge.Bridge{}
	connect *connectWindow

	// 系统在关机、终端里按了 Ctrl-C：不再问人
	shuttingDown atomic.Bool

	serverDir string
	cliPath   string
	nodePath  string
	dataDir   string
)

// bundled 是应用自带的那份服务端的版本。
func bundled() string {
	raw, err := os.ReadFile(filepath.Join(serverDir, "package.json"))
	if err != nil {
		return ""
	}
	var pkg struct{ Version string }
	_ = json.Unmarshal(raw, &pkg)
	return pkg.Version
}

var logMu sync.Mutex

// logLine 往用户数据目录里的 tna.log 追加一行；太大了就换一个。
func logLine(line string) {
	logMu.Lock()
	defer logMu.Unlock()
	// 磁盘满了也不能让应用跟着挂
	_ = os.MkdirAll(dataDir, 0o700)
	file := logFile()
	if info, err := os.Stat(file); err == nil && info.Size() > 10<<20 {
		_ = os.Rename(file, file+".1")
	}
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = f.WriteString(line + "\n")
}

func logFile() string { return filepath.Join(dataDir, "tna.log") }

var tnaLink = regexp.MustCompile(`(?i)^tna:`)

func linkIn(args []string) string {
	for _, arg := range args {
		if tnaLink.MatchString(arg) {
			return arg
		}
	}
	return ""
}

func flagValue(name string) string {
	for i, arg := range os.Args[1:] {
		if value, ok := strings.CutPrefix(arg, name+"="); ok {
			return value
		}
		if arg == name && i+2 < len(os.Args) {
			return os.Args[i+2]
		}
	}
	return ""
}

// locate 找出应用自带的服务端和 Node。打包好的应用里它们在资源目录；从源码跑时用 scripts/prepare.js 放好的那份。
func locate() {
	resources, _ := mygo.App.Path(mygo.PathResources)
	serverDir = firstNonEmpty(os.Getenv("TNA_SERVER_DIR"), filepath.Join(resources, "server"))
	cliPath = filepath.Join(serverDir, "src", "tna", "cli.js")
	if windows {
		// Windows 上服务端在 WSL 里跑，用的是那边的 Node
		return
	}
	candidates := []string{os.Getenv("TNA_NODE"), filepath.Join(resources, "runtime", "node"), filepath.Join(resources, runtime.GOOS+"-"+runtime.GOARCH, "runtime", "node")}
	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			nodePath = candidate
			return
		}
	}
	// 从源码跑、还没下载运行时：凑合用这台电脑上的
	if !mygo.App.IsPackaged() {
		nodePath = "node"
	}
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func main() {
	// 登录 shell 把应用自己再跑一遍来读环境（core.LoginEnv）：打印完就走，别的什么都不做
	if slices.Contains(os.Args[1:], core.PrintEnvFlag) {
		core.PrintEnv(os.Stdout)
		return
	}
	ensureWebSandbox()
	frontend, err := fs.Sub(ui, "src/ui")
	if err != nil {
		panic(err)
	}
	mygo.SetFrontend(frontend)
	app := mygo.App
	app.SetName("TNA")
	if dir := firstNonEmpty(flagValue("--user-data-dir"), os.Getenv("TNA_DESKTOP_DATA")); dir != "" {
		app.SetPath(mygo.PathUserData, dir)
	}
	if !app.RequestSingleInstanceLock() {
		return
	}
	dataDir, _ = app.Path(mygo.PathUserData)
	locate()
	if app.Version() == "" {
		app.SetVersion(bundled())
	}
	bindShell()

	// 启动时就点开的深链，窗口好了再处理
	var early struct {
		sync.Mutex
		links []string
		ready bool
	}
	arrive := func(link string) {
		early.Lock()
		if !early.ready {
			early.links = append(early.links, link)
			early.Unlock()
			return
		}
		early.Unlock()
		go openLink(link)
	}
	app.OnOpenURL(arrive)
	app.OnSecondInstance(func(args []string, _ string) {
		if link := linkIn(args); link != "" {
			arrive(link)
			return
		}
		go func() {
			if w := current(); w != nil {
				w.show()
			}
		}()
	})
	app.OnActivate(func(bool) {
		go func() {
			early.Lock()
			ready := early.ready
			early.Unlock()
			if w := current(); ready && w != nil {
				w.show()
			}
		}()
	})
	app.OnWindowAllClosed(func() {
		if !holdsForSwap(nil) {
			app.Quit()
		}
	})
	app.OnBeforeQuit(beforeQuit)
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() {
		for range signals {
			// 界面库自己会把信号变成一次退出，这里只记下「不用问人」
			shuttingDown.Store(true)
		}
	}()

	app.WhenReady(func() {
		go func() {
			defer func() {
				if r := recover(); r != nil {
					mygo.Dialog.Error("TNA", fmt.Sprint(r))
					app.Exit(1)
				}
			}()
			launchLink := linkIn(os.Args[1:])
			start(launchLink)
			early.Lock()
			early.ready = true
			pending := early.links
			early.links = nil
			early.Unlock()
			// 链接可能要等人答话，所以放在启动做完之后。带着链接启动、人又没答应：和平常打开一样
			if launchLink != "" && !openLink(launchLink) && !startedHidden() {
				if w := current(); w != nil {
					w.show()
				}
			}
			// 同一条链接常常从命令行参数和系统的打开事件各来一次：等人答完话再处理第二次，就会再问一遍
			seen := []string{launchLink}
			for _, link := range pending {
				if !slices.Contains(seen, link) {
					seen = append(seen, link)
					openLink(link)
				}
			}
		}()
	})
	if err := app.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// startedHidden：开机自启、或者带着 --hidden 启动的，不主动开窗口。
func startedHidden() bool {
	return slices.Contains(os.Args[1:], "--hidden") || mygo.App.WasOpenedAtLogin()
}

func start(launchLink string) {
	app := mygo.App
	language := os.Getenv("TNA_LANG")
	if language == "" {
		if preferred := app.PreferredLanguages(); len(preferred) > 0 {
			language = preferred[0]
		} else {
			language = app.Locale()
		}
	}
	core.SetLocale(language)
	store := core.OpenSettings(filepath.Join(dataDir, "settings.json"))
	watcher := newUpdater(updateChanged)
	exe, _ := os.Executable()
	env := core.LoginEnv(exe, core.EnvMap(os.Environ()), runtime.GOOS)
	env["TNA_LANG"] = core.Locale()
	// 页面沙箱的开关只管这个应用自己，不传给本机服务和它启动的 agent
	if webSandboxOff {
		logLine("web sandbox off: this system does not let bwrap create a user namespace (docs/tna/apps.md)")
		delete(env, sandboxOff)
		delete(env, sandboxNote)
	}
	runner := core.NativeRunner(nodePath, cliPath)
	if windows {
		runner = core.WslRunner(cliPath, core.Capture, os.Getenv("WSLENV"))
	}
	server := core.NewLocalServer(runner, env, bundled())
	server.OnLog = logLine
	var crashMu sync.Mutex
	var lastCrash time.Time
	server.OnCrash = func(code int) {
		logLine(fmt.Sprintf("local server exited: %d", code))
		mu.Lock()
		target, leaving := open[localID], quitting
		mu.Unlock()
		if leaving || target == nil {
			return
		}
		crashMu.Lock()
		again := time.Since(lastCrash) > time.Minute
		lastCrash = time.Now()
		crashMu.Unlock()
		// 第一次悄悄拉起来；一分钟内又挂就别反复试了
		if again {
			go target.connect()
			return
		}
		lines := strings.Split(server.Log(), "\n")
		target.screen(view{Screen: "error", Title: core.T("本机的 TNA 意外停了"), Detail: strings.Join(lines[max(0, len(lines)-8):], "\n")})
	}
	mu.Lock()
	settings, updates, local = store, watcher, server
	mu.Unlock()

	icon, template := trayIcon, false
	if mac {
		icon, template = trayTemplate, true
	}
	if made, err := mygo.NewTray(mygo.TrayOptions{ID: "tna", Icon: icon, IconIsTemplate: template, ToolTip: "TNA"}); err == nil {
		mu.Lock()
		tray = made
		mu.Unlock()
	} else {
		// 有的 Linux 桌面没有托盘：窗口照常用，只是关了窗就得从启动器里再点开
		logLine("tray: " + err.Error())
	}
	rebuildMenus()

	hidden := startedHidden()
	// 每台连着的服务器都在后台开着，有事才能提醒
	servers := store.Get().Servers
	for _, s := range servers {
		serverWindowFor(s.ID)
	}
	state, err := server.Status()
	// 只连别处的人，本机没有配置就不打扰
	if (err == nil && state.Configured) || len(servers) == 0 {
		serverWindowFor(localID)
	}
	// 带着链接启动的先不开窗口：链接要去哪个窗口、人答不答应，等 start 回去之后才知道
	if launchLink == "" && !hidden {
		if w := current(); w != nil {
			w.show()
		}
	}
	mygo.Power.OnResume(func() {
		go func() {
			mu.Lock()
			all := make([]*bridge.Bridge, 0, len(bridges))
			for _, b := range bridges {
				all = append(all, b)
			}
			wins := allWindows()
			mu.Unlock()
			for _, b := range all {
				b.Reset()
			}
			for _, w := range wins {
				w.retry()
			}
		}()
	})
	watcher.watch()
}

// ───────────────────────────── 退出 ─────────────────────────────

// leave 先停自己启动的服务再走；终端里启动的那个不归这里管。
func leave(then func()) {
	stopLocal(20 * time.Second)
	then()
}

// stopLocal 停掉自己启动的本机服务，最多等这么久。返回停稳了没有（不是自己启动的不用停，算停稳）。
func stopLocal(limit time.Duration) bool {
	mu.Lock()
	quitting = true
	server := local
	mu.Unlock()
	if server == nil {
		return true
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		server.Close()
	}()
	select {
	case <-done:
		return true
	case <-time.After(limit):
		logLine("local server did not stop in time")
		return false
	}
}

// installing：正在就地换应用的文件（swap）。这一段不能走：换到一半退出，装的目录就是半新半旧的。
var installing atomic.Bool

// holdsForSwap：正在换文件时把这次退出、关窗拦下来（e 可以是 nil：只问不拦）。
func holdsForSwap(e interface{ PreventDefault() }) bool {
	if !installing.Load() {
		return false
	}
	if e != nil {
		e.PreventDefault()
	}
	return true
}

var asking atomic.Bool

func beforeQuit(e *mygo.QuitEvent) {
	// 系统注销关机（Windows 上能认出来）拦不住，不拦。别的系统上是一个信号：拦下，装完就退出（leaveAfterSwap）
	if !e.SessionEnding && holdsForSwap(e) {
		return
	}
	mu.Lock()
	leaving, server := quitting, local
	mu.Unlock()
	if leaving {
		return
	}
	if e.SessionEnding {
		// 系统在注销或关机：拦不住，也等不了对话框，当场把自己启动的服务停好
		leave(func() {})
		return
	}
	e.PreventDefault()
	if asking.Swap(true) {
		return
	}
	go func() {
		defer asking.Store(false)
		// 信号和这次退出是同时来的，等那边把「不用问人」记上
		time.Sleep(50 * time.Millisecond)
		working := 0
		if server != nil && server.Owned() {
			mu.Lock()
			if w := open[localID]; w != nil {
				working = w.working
			}
			mu.Unlock()
		}
		if working > 0 && !shuttingDown.Load() {
			var owner *mygo.Window
			if w := current(); w != nil {
				owner = w.win
			}
			if ask(owner, mygo.MessageOptions{Type: mygo.MessageQuestion, Message: core.T("还有 {0} 个任务在做", working), Detail: core.T("退出后它们会停下，下次打开接着做。"), Buttons: []string{core.T("退出"), core.T("取消")}, DefaultButton: 1, CancelButton: 1}) != 0 {
				return
			}
		}
		leave(func() { mygo.App.Quit() })
	}()
}
