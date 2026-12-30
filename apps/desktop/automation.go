//go:build automation

package main

// 端到端测试（scripts/smoke.js）经这个插件看窗口、点菜单、在页面里跑脚本。
// 只有带 automation 标签的构建才有；发布的安装包不带。
import (
	"os"
	"strings"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/plugins/automation"
)

// 「存到哪儿」也一样：测试把路径写进一个文件；文件是空的就是人点了取消。
func init() {
	file := os.Getenv("TNA_SMOKE_SAVE")
	if file == "" {
		return
	}
	chooseSave = func(mygo.SaveDialogOptions) string {
		raw, _ := os.ReadFile(file)
		return strings.TrimSpace(string(raw))
	}
}

// 系统的对话框脚本点不了：测试把要选的文件夹写进一个文件，这里照着它回答。
func init() {
	file := os.Getenv("TNA_SMOKE_PICK")
	if file == "" {
		return
	}
	chooseFolder = func(mygo.OpenDialogOptions) ([]string, error) {
		raw, err := os.ReadFile(file)
		if err != nil || strings.TrimSpace(string(raw)) == "" {
			return nil, nil
		}
		return []string{strings.TrimSpace(string(raw))}, nil
	}
}
