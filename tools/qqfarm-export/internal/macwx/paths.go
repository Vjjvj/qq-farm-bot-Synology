// Package macwx：macOS 微信 4.x 数据目录发现与辅助（不含取钥）。
package macwx

import (
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"

	"qqfarm-export/internal/importer"
)

// AccountRoot 描述一个 macOS 微信账号数据根。
type AccountRoot struct {
	Root       string // 账号目录（含后缀）
	DBDir      string // .../db_storage
	DirName    string // 目录名（含 _xxxx）
	AccountKey string // 规范化 wxid（去掉本机后缀）
}

// UserHome 在 sudo 下仍返回原登录用户的家目录。
func UserHome() string {
	if u := strings.TrimSpace(os.Getenv("SUDO_USER")); u != "" && os.Geteuid() == 0 {
		if usr, err := user.Lookup(u); err == nil && usr.HomeDir != "" {
			return usr.HomeDir
		}
	}
	home, _ := os.UserHomeDir()
	return home
}

// ContainerDataHome 返回微信容器内的 Data 目录。
// 关键：插件注入在沙盒里的微信进程时，HOME 本身已经是
// .../Library/Containers/com.tencent.xinWeChat/Data，这时必须直接用它，
// 不能再拼一次 Containers，否则会出现双层嵌套（0.1.1 的 bug）。
// 非沙盒（CLI weicun-mac）下 HOME 是真实家目录，再补全容器路径。
func ContainerDataHome(home string) string {
	if home == "" {
		home = UserHome()
		// 任何 App Sandbox 进程里 HOME 就是自己的容器 Data。
		if os.Getenv("APP_SANDBOX_CONTAINER_ID") != "" && home != "" {
			return filepath.Clean(home)
		}
	}
	if IsSandboxContainerHome(home) {
		return filepath.Clean(home)
	}
	clean := strings.TrimRight(filepath.Clean(home), "/")
	suffix := string(filepath.Separator) + filepath.Join("Containers", "com.tencent.xinWeChat", "Data")
	if strings.HasSuffix(clean, suffix) {
		return clean
	}
	return filepath.Join(home, "Library", "Containers", "com.tencent.xinWeChat", "Data")
}

// IsSandboxContainerHome：形如 .../Library/Containers/<bundle-id>/Data。
func IsSandboxContainerHome(home string) bool {
	c := filepath.Clean(home)
	if filepath.Base(c) != "Data" {
		return false
	}
	return filepath.Base(filepath.Dir(filepath.Dir(c))) == "Containers" &&
		filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(c)))) == "Library"
}

// XWeChatFilesBase 是 macOS 容器内的 xwechat_files。
func XWeChatFilesBase(home string) string {
	return filepath.Join(ContainerDataHome(home), "Documents", "xwechat_files")
}

// DiscoverAccounts 列出含 db_storage 的账号目录（跳过 all_users / Backup）。
func DiscoverAccounts(home string) []AccountRoot {
	base := XWeChatFilesBase(home)
	ents, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	var out []AccountRoot
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if name == "all_users" || name == "Backup" || strings.HasPrefix(name, ".") {
			continue
		}
		root := filepath.Join(base, name)
		db := filepath.Join(root, "db_storage")
		st, err := os.Stat(db)
		if err != nil || !st.IsDir() {
			continue
		}
		out = append(out, AccountRoot{
			Root:       root,
			DBDir:      db,
			DirName:    name,
			AccountKey: importer.NormalizeWxid(name),
		})
	}
	return out
}

// PickAccount 按规范化 wxid 或目录名选账号；want 为空且只有一个则选它。
func PickAccount(all []AccountRoot, want string) (AccountRoot, bool) {
	want = strings.TrimSpace(want)
	if want == "" {
		if len(all) == 1 {
			return all[0], true
		}
		return AccountRoot{}, false
	}
	norm := importer.NormalizeWxid(want)
	for _, a := range all {
		if a.AccountKey == want || a.DirName == want || a.AccountKey == norm || a.DirName == norm {
			return a, true
		}
	}
	return AccountRoot{}, false
}

// RealUID 返回应归属文件的用户（sudo 时用 SUDO_UID）。
func RealUID() (uid, gid int) {
	uid = os.Getuid()
	gid = os.Getgid()
	if os.Geteuid() != 0 {
		return uid, gid
	}
	if s := os.Getenv("SUDO_UID"); s != "" {
		if n, err := strconv.Atoi(s); err == nil {
			uid = n
		}
	}
	if s := os.Getenv("SUDO_GID"); s != "" {
		if n, err := strconv.Atoi(s); err == nil {
			gid = n
		}
	}
	return uid, gid
}
