package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/core"
)

// 自动更新：从 GitHub 发布页下载，核对签名后换掉自己，重启前先停好本机服务。
// 换不了自己的装法（没配更新密钥的构建、系统包管理器装的 deb）改成提示去下载。
//
// 什么时候装分两种：
//   - macOS 和 AppImage：装的是备在旁边的一份（或那一个文件），正在跑的不受影响。发现了就在后台下好装好，问人要不要重启。
//   - 装在一个目录里的（Windows、Linux 上解压出来的）：装就是当场换掉目录里的文件，本机服务正从那里读代码。
//     所以先问人，点了「更新并重启」才停服务、下载、换文件、重启；不在服务还跑着的时候换。

const (
	repo       = "sundjly/perimeter-agent"
	checkEvery = 6 * time.Hour
)

// updateState 的 Status：idle、checking、downloading、found（有新版本，人点了才下载安装）、
// ready（装好了，重启就用上）、available（要手动下载）、error。
type updateState struct{ Status, Version string }

type updater struct {
	mu    sync.Mutex
	state updateState
	// pending 是 found 状态下等着装的那一版
	pending installer
	// failed 是装过却没装上的版本：不每隔几小时把整个包再下一遍
	failed   string
	onChange func(updateState)
}

// installer 是 *mygo.Update 里用到的那一点，测试里换成假的。
type installer interface {
	Install(ctx context.Context, progress func(downloaded, total int64)) error
}

// swapsInPlace 说装更新是不是当场换掉安装目录里的文件（见文件开头）。拿不准就当是：多问一句没有坏处。
func swapsInPlace(goos string, env func(string) string) bool {
	if goos == "darwin" {
		return false
	}
	// 只有 Linux 上有 AppImage，那边的绝对路径以 / 开头（不用 filepath.IsAbs：它按跑测试的那个系统判断）
	return !(goos == "linux" && strings.HasPrefix(env("APPIMAGE"), "/") && strings.HasPrefix(env("APPDIR"), "/"))
}

// 能自己更新时去哪里找、找到的那一版怎么装；测试里换掉。
var (
	selfUpdating = func() bool { return mygo.Updater.Enabled() }
	findUpdate   = func(ctx context.Context) (string, installer, error) {
		found, err := mygo.Updater.Check(ctx)
		if err != nil || found == nil {
			return "", nil, err
		}
		return found.Version, found, nil
	}
	inPlace = func() bool { return swapsInPlace(runtime.GOOS, os.Getenv) }
)

func newUpdater(onChange func(updateState)) *updater {
	return &updater{state: updateState{Status: "idle"}, onChange: onChange}
}

func (u *updater) current() updateState {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.state
}

func (u *updater) set(next updateState) {
	u.mu.Lock()
	u.state = next
	u.mu.Unlock()
	u.onChange(next)
}

// byHand 问 GitHub 最新的正式版是哪个；比现在的新就返回它的版本号。
func byHand(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/repos/"+repo+"/releases/latest", nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "tna-desktop")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	// 还没有任何发布
	if res.StatusCode == http.StatusNotFound {
		return "", nil
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return "", &http.ProtocolError{ErrorString: res.Status}
	}
	var release struct {
		TagName string `json:"tag_name"`
	}
	if err := json.NewDecoder(res.Body).Decode(&release); err != nil {
		return "", err
	}
	version := strings.TrimPrefix(release.TagName, "v")
	if core.Newer(version, mygo.App.Version()) {
		return version, nil
	}
	return "", nil
}

// check 返回检查后的状态；下载在后台继续。
func (u *updater) check() updateState {
	u.mu.Lock()
	if u.state.Status == "ready" || u.state.Status == "found" || u.state.Status == "checking" || u.state.Status == "downloading" {
		state := u.state
		u.mu.Unlock()
		return state
	}
	u.state = updateState{Status: "checking"}
	u.mu.Unlock()
	u.onChange(updateState{Status: "checking"})
	ctx := context.Background()
	manual := func() {
		version := ""
		var err error
		if mygo.App.IsPackaged() {
			version, err = byHand(ctx)
		}
		switch {
		case err != nil:
			u.set(updateState{Status: "error"})
		case version != "":
			u.set(updateState{Status: "available", Version: version})
		default:
			u.set(updateState{Status: "idle"})
		}
	}
	if !selfUpdating() {
		manual()
		return u.current()
	}
	version, found, err := findUpdate(ctx)
	u.mu.Lock()
	failed := u.failed
	u.mu.Unlock()
	switch {
	case err != nil:
		u.set(updateState{Status: "error"})
	case found == nil:
		u.set(updateState{Status: "idle"})
	case version == failed:
		u.set(updateState{Status: "available", Version: version})
	case inPlace():
		u.mu.Lock()
		u.pending = found
		u.mu.Unlock()
		u.set(updateState{Status: "found", Version: version})
	default:
		u.set(updateState{Status: "downloading", Version: version})
		go func() {
			if err := found.Install(ctx, nil); err != nil {
				u.gaveUp(version, err)
				return
			}
			u.set(updateState{Status: "ready", Version: version})
		}()
	}
	return u.current()
}

// gaveUp：没装上（下载断了、目录写不进去）。改成提示去下载，这一版不再自己试。
func (u *updater) gaveUp(version string, err error) {
	logLine("update: " + err.Error())
	u.mu.Lock()
	u.failed, u.pending = version, nil
	u.mu.Unlock()
	u.set(updateState{Status: "available", Version: version})
}

// installNow 下载并装上 found 的那一版。只在本机服务停好之后叫。
func (u *updater) installNow() error {
	u.mu.Lock()
	pending, version := u.pending, u.state.Version
	u.mu.Unlock()
	if pending == nil {
		return errors.New("no update is waiting")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	if err := pending.Install(ctx, nil); err != nil {
		u.gaveUp(version, err)
		return err
	}
	u.mu.Lock()
	u.pending = nil
	u.mu.Unlock()
	u.set(updateState{Status: "ready", Version: version})
	return nil
}

func (u *updater) watch() {
	if !mygo.App.IsPackaged() {
		return
	}
	// 装着试用版（1.0.0-rc.2 这样）的人接着收试用版，直到正式版出来；装着正式版的人不收试用版
	mygo.Updater.SetPrereleases(strings.Contains(mygo.App.Version(), "-"))
	go func() {
		for {
			u.check()
			time.Sleep(checkEvery)
		}
	}()
}

func download() { _ = openExternal("https://github.com/" + repo + "/releases/latest") }

// updateChanged：有新版本了提醒一次；同一个要手动下载的版本不反复提。
func updateChanged(state updateState) {
	refresh()
	if state.Status != "ready" && state.Status != "found" && !(state.Status == "available" && settings.Get().SkippedVersion != state.Version) {
		return
	}
	settings.Update(func(d *core.Data) { d.SkippedVersion = state.Version })
	notify(core.T("有新版本 {0}", state.Version), "", func() { offerUpdate(false) })
}

// stopBeforeSwap：换文件前等本机服务停稳，最多这么久。比 LocalServer.Stop 自己的上限（约 65 秒）长。
const stopBeforeSwap = 90 * time.Second

var (
	errStillRunning = errors.New("the local server is still running")
	errSwapping     = errors.New("an update is already being installed")
)

// swap 换应用的文件，一次只有一份在做。从开始停服务到换完，退出和关窗都被拦着（holdsForSwap）。
// stopped 说本机确实没有服务在跑了：它还在用装的目录里的东西时不换。
func swap(stopped func() bool, install func() error) error {
	if !installing.CompareAndSwap(false, true) {
		return errSwapping
	}
	defer installing.Store(false)
	if !stopped() {
		return errStillRunning
	}
	return install()
}

// localStopped 停掉自己启动的本机服务，再看一眼确实没有服务在跑：终端里启动的那一份不归这里停，但它在跑就不能换文件。
func localStopped() bool {
	if !stopLocal(stopBeforeSwap) {
		return false
	}
	mu.Lock()
	server := local
	mu.Unlock()
	return server == nil || server.Quiet()
}

// leaveAfterSwap：换完（或者没换成）之后重启用上。这期间系统叫它退出过（关机、注销、kill）的话就退出，不再回来。
func leaveAfterSwap(askedToQuit bool, quit, relaunch func()) {
	if askedToQuit {
		quit()
		return
	}
	relaunch()
}

// updateInPlace 是就地换文件的装法（Windows、解压到目录里的 Linux 版）：停服务、下载、换文件、重启。
func updateInPlace(owner *mygo.Window, version string) {
	mu.Lock()
	target := open[localID]
	mu.Unlock()
	if target != nil {
		target.screen(view{Screen: "busy", Title: core.T("正在更新到 {0}…", version)})
	}
	err := swap(localStopped, updates.installNow)
	if errors.Is(err, errSwapping) {
		return
	}
	// 没装上也重启：服务已经停了，回到原来的版本接着用
	if !shuttingDown.Load() {
		switch {
		case errors.Is(err, errStillRunning):
			ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("没能更新到 {0}", version), Detail: core.T("本机的 TNA 还在运行，这次先不更新。它要是在终端里启动的，先运行 tna stop 再更新。")})
		case err != nil:
			if ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("没能更新到 {0}", version), Detail: core.T("这一版要手动下载安装。"), Buttons: []string{core.T("去下载"), core.T("以后再说")}, DefaultButton: 0, CancelButton: 1}) == 0 {
				download()
			}
		}
	}
	leaveAfterSwap(shuttingDown.Load(), mygo.App.Quit, func() { mygo.App.Relaunch() })
}

// offerUpdate 问人要不要更新；asked 表示是人自己点的「检查更新」，没有新版本也要回个话。
func offerUpdate(asked bool) {
	state := updates.current()
	if asked {
		state = updates.check()
	}
	var owner *mygo.Window
	if w := current(); w != nil {
		owner = w.win
	}
	later := core.T("以后再说")
	switch {
	case state.Status == "ready":
		if ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("有新版本 {0}", state.Version), Detail: core.T("下载好了，重启就用上。没做完的任务会接着做。"), Buttons: []string{core.T("重启并更新"), later}, DefaultButton: 0, CancelButton: 1}) == 0 {
			leave(func() { mygo.App.Relaunch() })
		}
	case state.Status == "found":
		if ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("有新版本 {0}", state.Version), Detail: core.T("更新时会先停下本机的 TNA，下载装好后自动重启，要一两分钟。没做完的任务会接着做。"), Buttons: []string{core.T("更新并重启"), later}, DefaultButton: 0, CancelButton: 1}) == 0 {
			updateInPlace(owner, state.Version)
		}
	case state.Status == "available":
		if ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: core.T("有新版本 {0}", state.Version), Detail: core.T("这一版要手动下载安装。"), Buttons: []string{core.T("去下载"), later}, DefaultButton: 0, CancelButton: 1}) == 0 {
			download()
		}
	case asked:
		message, detail := core.T("已经是最新的"), core.T("当前是 {0}", mygo.App.Version())
		if state.Status == "error" {
			message = core.T("没能检查更新")
		} else if state.Status == "downloading" {
			message, detail = core.T("有新版本 {0}", state.Version), core.T("正在下载，好了会告诉你。")
		}
		ask(owner, mygo.MessageOptions{Type: mygo.MessageInfo, Message: message, Detail: detail})
	}
}
