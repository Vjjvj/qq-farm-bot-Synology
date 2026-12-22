//go:build !darwin

package macwx

import (
	"context"
	"errors"
	"time"

	"qqfarm-export/internal/importer"
)

// KeyScanProgress 仅 darwin 使用。
type KeyScanProgress func(pct int, note string)

// ScanProcessKeys 仅 darwin 实现。
func ScanProcessKeys(pid int, dbDir string, verbose bool) (*importer.KeyMatcher, string, error) {
	return nil, "", errors.New("内存取钥仅支持 macOS")
}

// DiagnoseAttach 仅 darwin 实现。
func DiagnoseAttach(verbose bool) []string {
	return []string{"非 macOS，跳过"}
}

// ScanSelfKeys 仅 darwin 实现。
func ScanSelfKeys(dbDir string, verbose bool) (*importer.KeyMatcher, string, error) {
	return nil, "", errors.New("内存取钥仅支持 macOS")
}

// ScanSelfKeysCtx 仅 darwin 实现。
func ScanSelfKeysCtx(ctx context.Context, dbDir string, timeout time.Duration, progress KeyScanProgress, verbose bool) (*importer.KeyMatcher, string, error) {
	_ = ctx
	_ = timeout
	_ = progress
	return nil, "", errors.New("内存取钥仅支持 macOS")
}
