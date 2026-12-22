package macwx

import (
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

// FindWeChatPID 查找当前运行中的 WeChat 进程 PID。
func FindWeChatPID() (int, error) {
	out, err := exec.Command("pgrep", "-x", "WeChat").Output()
	if err != nil {
		return 0, fmt.Errorf("未找到微信进程，请先打开并登录微信")
	}
	for _, line := range strings.Fields(string(out)) {
		pid, err := strconv.Atoi(line)
		if err == nil && pid > 0 {
			return pid, nil
		}
	}
	return 0, fmt.Errorf("未找到微信进程")
}
