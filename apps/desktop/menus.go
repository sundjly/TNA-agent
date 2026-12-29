package main

import (
	"fmt"
	"os"
	"strconv"

	"github.com/egoist/mygo"

	"github.com/sundjly/perimeter-agent/apps/desktop/core"
)

// 菜单和托盘由一个协程照着当前状态重画：谁觉得该变了就敲它一下，敲得再密也只按最新的状态画。
var (
	redraw      = make(chan struct{}, 1)
	redrawMenus = make(chan struct{}, 1)
)

func init() {
	go func() {
		for {
			select {
			case <-redrawMenus:
				drawMenus()
				drawStatus()
			case <-redraw:
				drawStatus()
			}
		}
	}()
}

func poke(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// refresh：待办数、运行数变了，角标、托盘、防休眠一起跟上。
func refresh() { poke(redraw) }

// rebuildMenus：服务器多了少了、开关变了，整个菜单重来。
func rebuildMenus() { poke(redrawMenus) }

func servers() []core.Server {
	return append([]core.Server{{ID: localID, Name: core.T("这台电脑")}}, settings.Get().Servers...)
}

func click(fn func()) func(*mygo.MenuItem, *mygo.Window) {
	return func(*mygo.MenuItem, *mygo.Window) { go fn() }
}

func showServer(id string) func() {
	return func() {
		if w := serverWindowFor(id); w != nil {
			w.show()
		}
	}
}

func about() {
	mygo.App.ShowAboutPanel(mygo.AboutPanelOptions{ApplicationName: "TNA", ApplicationVersion: mygo.App.Version(), Copyright: "Apache-2.0", Credits: website})
}

func updateItems() []*mygo.MenuItem {
	state := updates.current()
	if state.Status != "ready" && state.Status != "found" && state.Status != "available" {
		return nil
	}
	return []*mygo.MenuItem{{Label: core.T("有新版本 {0}", state.Version), Click: click(func() { offerUpdate(false) })}}
}

func drawMenus() {
	if settings == nil {
		return
	}
	sep := mygo.Separator
	aboutItem := &mygo.MenuItem{Label: core.T("关于 TNA"), Click: click(about)}
	prefs := func() *mygo.MenuItem {
		return &mygo.MenuItem{Label: core.T("设置…"), Accelerator: "CmdOrCtrl+,", Click: click(page("#/settings"))}
	}
	quit := func() *mygo.MenuItem {
		return &mygo.MenuItem{Label: core.T("退出 TNA"), Accelerator: "CmdOrCtrl+Q", Click: click(mygo.App.Quit)}
	}
	check := func() *mygo.MenuItem {
		return &mygo.MenuItem{Label: core.T("检查更新…"), Click: click(func() { offerUpdate(true) })}
	}
	switches := func() []*mygo.MenuItem {
		return []*mygo.MenuItem{
			{Label: core.T("开机时启动"), Type: mygo.MenuItemCheckbox, Checked: mygo.App.OpenAtLogin(), Click: func(item *mygo.MenuItem, _ *mygo.Window) {
				on := item.IsChecked()
				go func() {
					if err := mygo.App.SetOpenAtLogin(on); err != nil {
						logLine("open at login: " + err.Error())
					}
					rebuildMenus()
				}()
			}},
			{Label: core.T("有任务在做时不让电脑睡着"), Type: mygo.MenuItemCheckbox, Checked: settings.Get().KeepAwake, Click: func(item *mygo.MenuItem, _ *mygo.Window) {
				on := item.IsChecked()
				go func() {
					settings.Update(func(d *core.Data) { d.KeepAwake = on })
					rebuildMenus()
				}()
			}},
		}
	}
	// AppImage 每次挂载的位置都变；Windows 的 tna 在 WSL 里：这两种不给装
	command := func() []*mygo.MenuItem {
		if windows || os.Getenv("APPIMAGE") != "" || nodePath == "" {
			return nil
		}
		return []*mygo.MenuItem{{Label: core.T("安装 tna 命令"), Click: click(installCommand)}}
	}
	join := func(groups ...[]*mygo.MenuItem) []*mygo.MenuItem {
		var out []*mygo.MenuItem
		for _, group := range groups {
			out = append(out, group...)
		}
		return out
	}
	one := func(items ...*mygo.MenuItem) []*mygo.MenuItem { return items }

	var menu []*mygo.MenuItem
	if mac {
		menu = append(menu, &mygo.MenuItem{Label: "TNA", Submenu: join(
			one(aboutItem, check(), sep(), prefs()), switches(), command(),
			one(sep(), &mygo.MenuItem{Role: mygo.RoleHide, Label: core.T("隐藏 TNA")}, &mygo.MenuItem{Role: mygo.RoleHideOthers, Label: core.T("隐藏其他")}, &mygo.MenuItem{Role: mygo.RoleUnhide, Label: core.T("全部显示")}, sep(), quit()),
		)})
	}
	file := one(
		&mygo.MenuItem{Label: core.T("交办新任务"), Accelerator: "CmdOrCtrl+N", Click: click(page("#/new"))},
		&mygo.MenuItem{Label: core.T("搜索"), Accelerator: "CmdOrCtrl+P", Click: click(page("#/search"))}, sep(),
		&mygo.MenuItem{Label: core.T("添加仓库…"), Accelerator: "CmdOrCtrl+O", Click: click(func() { pickRepo(windowOf(localID)) })},
	)
	if !mac {
		file = join(file, one(sep(), prefs()), switches(), command(), one(sep(), quit()))
	}
	menu = append(menu, &mygo.MenuItem{Label: core.T("文件"), Submenu: file}, &mygo.MenuItem{Label: core.T("编辑"), Role: mygo.RoleEditMenu})
	menu = append(menu, &mygo.MenuItem{Label: core.T("显示"), Submenu: one(
		&mygo.MenuItem{Label: core.T("重新载入"), Accelerator: "CmdOrCtrl+R", Click: func(_ *mygo.MenuItem, win *mygo.Window) {
			if win == nil {
				win = mygo.FocusedWindow()
			}
			if win != nil && win.Page() != nil {
				go win.Page().Reload()
			}
		}}, sep(),
		&mygo.MenuItem{Role: mygo.RoleResetZoom}, &mygo.MenuItem{Role: mygo.RoleZoomIn}, &mygo.MenuItem{Role: mygo.RoleZoomOut}, sep(),
		&mygo.MenuItem{Role: mygo.RoleToggleFullScreen}, &mygo.MenuItem{Role: mygo.RoleToggleDevTools},
	)})
	var list []*mygo.MenuItem
	for i, s := range servers() {
		item := &mygo.MenuItem{Label: s.Name, Click: click(showServer(s.ID))}
		if i < 9 {
			item.Accelerator = "CmdOrCtrl+" + strconv.Itoa(i+1)
		}
		list = append(list, item)
	}
	list = append(list, sep(), &mygo.MenuItem{Label: core.T("连接别的 TNA…"), Click: click(func() { askTarget(nil) })}, &mygo.MenuItem{Label: core.T("重启本机的 TNA"), Click: click(restartLocal)})
	for _, s := range settings.Get().Servers {
		list = append(list, &mygo.MenuItem{Label: core.T("断开 {0}", s.Name), Click: click(func() { forget(s) })})
	}
	menu = append(menu, &mygo.MenuItem{Label: core.T("服务器"), Submenu: list}, &mygo.MenuItem{Label: core.T("窗口"), Role: mygo.RoleWindowMenu})
	help := one(&mygo.MenuItem{Label: core.T("使用说明"), Click: click(func() { _ = mygo.Shell.OpenExternal(docs) })}, &mygo.MenuItem{Label: core.T("查看日志"), Click: click(openLog)})
	if !mac {
		help = append(help, check(), aboutItem)
	}
	menu = append(menu, &mygo.MenuItem{Label: core.T("帮助"), Role: mygo.RoleHelp, Submenu: help})
	mygo.App.SetMenu(mygo.NewMenu(menu))
}

func drawStatus() {
	if settings == nil {
		return
	}
	mu.Lock()
	all := allWindows()
	total, localWorking := 0, 0
	var firstWaiting *serverWindow
	for _, w := range all {
		total += w.waiting
		if w.waiting > 0 && firstWaiting == nil {
			firstWaiting = w
		}
		if w.server.ID == localID {
			localWorking = w.working
		}
	}
	icon := tray
	mu.Unlock()
	summary := core.T("没有事等你")
	if total > 0 {
		summary = core.T("{0} 件事等你", total)
	}
	mygo.App.SetBadgeCount(total)
	if icon != nil {
		icon.SetToolTip("TNA — " + summary)
		if mac {
			title := ""
			if total > 0 {
				title = strconv.Itoa(total)
			}
			icon.SetTitle(title)
		}
		known := settings.Get().Servers
		items := []*mygo.MenuItem{{Label: summary, Disabled: total == 0, Click: click(func() {
			if firstWaiting != nil {
				firstWaiting.show()
			} else if w := current(); w != nil {
				w.show()
			}
		})}, mygo.Separator()}
		for _, s := range servers() {
			label := s.Name
			if s.ID == localID && len(known) == 0 {
				label = core.T("打开 TNA")
			}
			items = append(items, &mygo.MenuItem{Label: label, Click: click(showServer(s.ID))})
		}
		items = append(items, &mygo.MenuItem{Label: core.T("交办新任务"), Click: click(page("#/new"))}, mygo.Separator())
		items = append(items, updateItems()...)
		items = append(items, &mygo.MenuItem{Label: core.T("退出 TNA"), Click: click(mygo.App.Quit)})
		icon.SetMenu(mygo.NewMenu(items))
	}
	// 只有本机的任务靠这台电脑醒着
	busy := settings.Get().KeepAwake && localWorking > 0
	mu.Lock()
	var release func()
	hold := busy && awake == nil
	if !busy && awake != nil {
		release, awake = awake, nil
	}
	mu.Unlock()
	if release != nil {
		release()
	}
	if hold {
		held := mygo.Power.KeepAwake(fmt.Sprintf("TNA: %d", localWorking), false)
		mu.Lock()
		awake = held
		mu.Unlock()
	}
}

// contextMenu 把右键菜单收成剪切、复制、粘贴：链接上不出菜单，没选中文字的地方也不出。
func contextMenu(e *mygo.ContextMenuEvent) {
	if e.LinkURL != "" || (!e.Editable && e.SelectionText == "") {
		e.PreventDefault()
		return
	}
	e.Menu.Remove(mygo.ContextMenuBack, mygo.ContextMenuForward, mygo.ContextMenuReload, mygo.ContextMenuStop, mygo.ContextMenuInspect,
		mygo.ContextMenuSearchWeb, mygo.ContextMenuShare, mygo.ContextMenuPrint, mygo.ContextMenuOpenLink, mygo.ContextMenuOpenLinkInNewWindow,
		mygo.ContextMenuDownloadLink, mygo.ContextMenuOpenFrameInNewWindow)
}
