package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

type fakeUpdate struct {
	mu    sync.Mutex
	calls int
	err   error
}

func (f *fakeUpdate) Install(context.Context, func(int64, int64)) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	return f.err
}

func (f *fakeUpdate) installs() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// 换掉「去哪里找更新」和「是不是当场换文件」，返回记着每次状态的更新器。
func updaterWith(t *testing.T, update *fakeUpdate, swaps bool) (*updater, func() string) {
	t.Helper()
	oldEnabled, oldFind, oldPlace, oldDir := selfUpdating, findUpdate, inPlace, dataDir
	t.Cleanup(func() { selfUpdating, findUpdate, inPlace, dataDir = oldEnabled, oldFind, oldPlace, oldDir })
	dataDir = t.TempDir()
	selfUpdating = func() bool { return true }
	findUpdate = func(context.Context) (string, installer, error) { return "2.0.0", update, nil }
	inPlace = func() bool { return swaps }
	var mu sync.Mutex
	var seen []string
	u := newUpdater(func(s updateState) {
		mu.Lock()
		seen = append(seen, s.Status)
		mu.Unlock()
	})
	return u, func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.Join(seen, " ")
	}
}

func settled(t *testing.T, u *updater, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for u.current().Status != want {
		if time.Now().After(deadline) {
			t.Fatalf("状态停在 %q，等的是 %q", u.current().Status, want)
		}
		time.Sleep(time.Millisecond)
	}
}

// 装在目录里的：装更新就是换掉本机服务正在用的文件。发现了只告诉人，不动；
// 人点了（服务停好之后）才装。以前发现了就在后台换，服务还跑着。
func TestDirectoryInstallsWaitForTheUser(t *testing.T) {
	update := &fakeUpdate{}
	u, seen := updaterWith(t, update, true)
	if got := u.check(); got.Status != "found" || got.Version != "2.0.0" {
		t.Fatalf("发现新版本后是 %+v", got)
	}
	// 隔几小时再查一遍也一样
	u.check()
	time.Sleep(20 * time.Millisecond)
	if update.installs() != 0 {
		t.Fatal("人还没点，就已经在换文件了")
	}
	if err := u.installNow(); err != nil || update.installs() != 1 || u.current().Status != "ready" {
		t.Fatalf("点了之后：%v，装了 %d 次，状态 %q", err, update.installs(), u.current().Status)
	}
	if seen() != "checking found ready" {
		t.Fatalf("一路的状态：%s", seen())
	}
	if err := u.installNow(); err == nil || update.installs() != 1 {
		t.Fatal("没有等着装的版本时不该再装")
	}
}

// macOS 和 AppImage：装的是备在旁边的一份，后台装好再问要不要重启。
func TestStagedInstallsHappenInTheBackground(t *testing.T) {
	update := &fakeUpdate{}
	u, seen := updaterWith(t, update, false)
	u.check()
	settled(t, u, "ready")
	if update.installs() != 1 || seen() != "checking downloading ready" {
		t.Fatalf("装了 %d 次，状态 %s", update.installs(), seen())
	}
	// 已经装好等重启了：再查不重装
	u.check()
	if update.installs() != 1 {
		t.Fatal("装好了又装一遍")
	}
}

// 没装上：改成提示去下载，这一版不每隔几小时再把整个包下一遍。
func TestAFailedInstallIsNotRetriedForever(t *testing.T) {
	for name, swaps := range map[string]bool{"后台装的": false, "点了才装的": true} {
		t.Run(name, func(t *testing.T) {
			update := &fakeUpdate{err: errors.New("disk full")}
			u, _ := updaterWith(t, update, swaps)
			u.check()
			if swaps {
				if err := u.installNow(); err == nil {
					t.Fatal("装不上却没报错")
				}
			}
			settled(t, u, "available")
			if got := u.check(); got.Status != "available" || got.Version != "2.0.0" || update.installs() != 1 {
				t.Fatalf("再查一遍：%+v，装了 %d 次", got, update.installs())
			}
		})
	}
}

func TestWhichInstallsSwapFilesInPlace(t *testing.T) {
	env := func(vars map[string]string) func(string) string {
		return func(name string) string { return vars[name] }
	}
	image := map[string]string{"APPIMAGE": "/home/me/TNA.AppImage", "APPDIR": "/tmp/.mount_TNAabc"}
	for _, c := range []struct {
		goos string
		vars map[string]string
		want bool
	}{
		{"darwin", nil, false},
		{"linux", image, false},
		{"linux", nil, true},
		{"linux", map[string]string{"APPIMAGE": "TNA.AppImage", "APPDIR": "/tmp/x"}, true},
		{"linux", map[string]string{"APPIMAGE": "/home/me/TNA.AppImage"}, true},
		{"windows", nil, true},
		{"windows", image, true},
	} {
		if got := swapsInPlace(c.goos, env(c.vars)); got != c.want {
			t.Errorf("swapsInPlace(%s, %v) = %v", c.goos, c.vars, got)
		}
	}
}

// 就地换文件的那一段不让走：换到一半退出，装的目录是半新半旧的。
// 这里走的是真的那几个入口：退出前问的 beforeQuit、关窗和「窗口都关了」用的 holdsForSwap、登记仓库的 addRepo。
func TestTheAppStaysWhileFilesAreBeingSwapped(t *testing.T) {
	stopped := 0
	err := swap(func() bool { stopped++; return true }, func() error {
		quit := &mygo.QuitEvent{}
		beforeQuit(quit)
		if !quit.DefaultPrevented() {
			t.Error("正在换文件，退出却放行了")
		}
		// 拦下就完了：不去走「要不要退出」那一套（人点了「退出」就真走了）
		if asking.Load() {
			t.Error("正在换文件，却还去问要不要退出")
		}
		// 系统注销关机拦不住，不拦。quitting 先立起来，免得它往下走去停服务
		mu.Lock()
		quitting = true
		mu.Unlock()
		ending := &mygo.QuitEvent{SessionEnding: true}
		beforeQuit(ending)
		mu.Lock()
		quitting = false
		mu.Unlock()
		if ending.DefaultPrevented() {
			t.Error("系统在注销关机，不该拦")
		}
		closing := &mygo.CloseEvent{}
		if !holdsForSwap(closing) || !closing.DefaultPrevented() {
			t.Error("正在换文件，窗口却关得掉")
		}
		if !holdsForSwap(nil) {
			t.Error("正在换文件，窗口都关了就退出了")
		}
		// 这时登记仓库会把服务又启动起来：不做（做了的话要去开窗口，这里没有界面，回不来）
		added := make(chan struct{})
		go func() {
			defer close(added)
			addRepo(t.TempDir())
		}()
		select {
		case <-added:
		case <-time.After(2 * time.Second):
			t.Error("正在换文件，却还去登记仓库")
		}
		// 另一处同时点了「更新并重启」：只做一份
		if err := swap(func() bool { t.Error("第二份也去停服务了"); return true }, func() error { t.Error("第二份也去换文件了"); return nil }); !errors.Is(err, errSwapping) {
			t.Errorf("同时来的第二份：%v", err)
		}
		return nil
	})
	if err != nil || stopped != 1 {
		t.Fatalf("swap = %v，停了 %d 次服务", err, stopped)
	}
	// 换完了就不再拦
	closing := &mygo.CloseEvent{}
	if holdsForSwap(closing) || closing.DefaultPrevented() {
		t.Error("换完了还拦着")
	}
}

// 本机还有服务在跑就不换文件：它还在用装的目录里的东西。出的错原样带出来，拦着的也要放开。
func TestFilesAreOnlySwappedOnceTheServerHasStopped(t *testing.T) {
	ran := 0
	install := func() error { ran++; return nil }
	if err := swap(func() bool { return false }, install); !errors.Is(err, errStillRunning) || ran != 0 {
		t.Fatalf("服务还在跑：err=%v，换了 %d 次", err, ran)
	}
	if holdsForSwap(nil) {
		t.Fatal("没换成，却还拦着不让走")
	}
	failed := errors.New("download failed")
	if err := swap(func() bool { return true }, func() error { return failed }); !errors.Is(err, failed) {
		t.Fatalf("装的时候出的错要原样带出来：%v", err)
	}
	if holdsForSwap(nil) {
		t.Fatal("装坏了，却还拦着不让走")
	}
}

// 换文件的时候系统叫它退出过（关机、注销、kill）：装完就退出，不再自己回来。
func TestAnAppToldToQuitDoesNotComeBack(t *testing.T) {
	for _, asked := range []bool{true, false} {
		quit, relaunched := 0, 0
		leaveAfterSwap(asked, func() { quit++ }, func() { relaunched++ })
		if (quit == 1) != asked || (relaunched == 1) == asked {
			t.Errorf("叫它退出过=%v：退出 %d 次，重启 %d 次", asked, quit, relaunched)
		}
	}
}
