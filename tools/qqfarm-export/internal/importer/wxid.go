package importer

import (
	"regexp"
	"strings"
)

// 微信数据目录名形如 wxid_xxxx_4eba：末尾 _+4~8 位十六进制是本机目录后缀，
// 不是微信号本身。同一微信号重装后后缀会变，导入必须按去掉后缀后的 wxid 归到同一账号。

var dirSuffix = regexp.MustCompile(`(?i)_([0-9a-f]{4,8})$`)

// NormalizeWxid 把上传目录名 / 账号目录名收成稳定的微信号键。
// 空串、纯数字（文件传输助手一类）原样返回；已是规范化形式的再跑一次不变。
func NormalizeWxid(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, `/`)
	if i := strings.LastIndex(s, "/"); i >= 0 {
		s = s[i+1:]
	}
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "all_users") || strings.EqualFold(s, "Backup") || strings.EqualFold(s, "All Users") {
		return s
	}
	// wxid_xxx_abcd / wxid_xxx_4eba
	if strings.HasPrefix(strings.ToLower(s), "wxid_") {
		return dirSuffix.ReplaceAllString(s, "")
	}
	// 其它带本机后缀的目录（少见）也去掉末尾 _hex
	if dirSuffix.MatchString(s) && strings.Count(s, "_") >= 1 {
		return dirSuffix.ReplaceAllString(s, "")
	}
	return s
}
