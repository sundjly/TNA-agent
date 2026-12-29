package core

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
)

// Server 是连过的一台服务器。URL 是窗口打开的地址；经加密隧道连的，URL 是本机转发的端口，URLs 是隧道地址。
type Server struct {
	ID   string   `json:"id"`
	URL  string   `json:"url,omitempty"`
	Name string   `json:"name,omitempty"`
	URLs []string `json:"urls,omitempty"`
}

// Data 是桌面外壳自己记的东西：连过哪些服务器、几个开关。凭证不在这里，都在各自的浏览器会话里；
// 窗口的位置由界面库按窗口记。
type Data struct {
	Servers        []Server
	Last           string
	KeepAwake      bool
	LocalUsed      bool
	ToldBackground bool
	SkippedVersion string
}

// Settings 读写 settings.json。认不得的键原样留着：旧版本写的、新版本写的都不丢。
type Settings struct {
	file string
	mu   sync.Mutex
	data Data
	rest map[string]json.RawMessage
}

func OpenSettings(file string) *Settings {
	s := &Settings{file: file, data: Data{KeepAwake: true}, rest: map[string]json.RawMessage{}}
	raw, err := os.ReadFile(file)
	if err != nil {
		// 第一次打开
		return s
	}
	var all map[string]json.RawMessage
	if json.Unmarshal(raw, &all) != nil || all == nil {
		// 文件坏了：从头来
		return s
	}
	s.rest = all
	// 一个键的类型不对只丢那一个键
	var servers []json.RawMessage
	_ = json.Unmarshal(all["servers"], &servers)
	for _, item := range servers {
		var server Server
		if json.Unmarshal(item, &server) != nil || server.ID == "" {
			continue
		}
		if server.ID != "local" {
			if u, err := url.Parse(server.URL); err != nil || u.Scheme == "" || u.Host == "" {
				continue
			}
		}
		s.data.Servers = append(s.data.Servers, server)
	}
	_ = json.Unmarshal(all["last"], &s.data.Last)
	_ = json.Unmarshal(all["keepAwake"], &s.data.KeepAwake)
	_ = json.Unmarshal(all["localUsed"], &s.data.LocalUsed)
	_ = json.Unmarshal(all["toldBackground"], &s.data.ToldBackground)
	_ = json.Unmarshal(all["skippedVersion"], &s.data.SkippedVersion)
	return s
}

func (d Data) clone() Data {
	d.Servers = slices.Clone(d.Servers)
	for i := range d.Servers {
		d.Servers[i].URLs = slices.Clone(d.Servers[i].URLs)
	}
	return d
}

// Get 返回一份副本。
func (s *Settings) Get() Data {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.data.clone()
}

// Update 改完就写盘：先写到旁边再改名，断电也不会留下半个文件。
func (s *Settings) Update(change func(d *Data)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data.clone()
	change(&next)
	s.data = next
	if next.Servers == nil {
		next.Servers = []Server{}
	}
	all := map[string]any{}
	for key, value := range s.rest {
		all[key] = value
	}
	all["servers"], all["keepAwake"], all["localUsed"], all["toldBackground"] = next.Servers, next.KeepAwake, next.LocalUsed, next.ToldBackground
	delete(all, "last")
	delete(all, "skippedVersion")
	if next.Last != "" {
		all["last"] = next.Last
	}
	if next.SkippedVersion != "" {
		all["skippedVersion"] = next.SkippedVersion
	}
	raw, err := json.MarshalIndent(all, "", "\t")
	if err != nil {
		return
	}
	// 磁盘满了、目录只读：记不住也不能让应用跟着挂
	_ = os.MkdirAll(filepath.Dir(s.file), 0o700)
	temp := s.file + "." + strconv.Itoa(os.Getpid())
	if os.WriteFile(temp, raw, 0o600) != nil {
		return
	}
	if os.Rename(temp, s.file) != nil {
		_ = os.Remove(temp)
	}
}
