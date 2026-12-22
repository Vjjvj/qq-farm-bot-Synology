//go:build darwin

package macwx

// 通过 task_for_pid + mach_vm_read 只读扫描微信进程内存，
// 用各库 page1 HMAC 校验候选 32 字节密钥。不调用 ptrace、不需要重新登录。
//
// 背景：本机 4.1.15 + Xcode lldb 的 debugserver 在 PT_ATTACHEXC 时 SIGSEGV，
// 导致 CCKeyDerivationPBKDF 断点方案无法落地；但 task_for_pid 本身成功，
// 因此改走 mach 虚拟内存读取。

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Foundation
#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <mach/vm_region.h>
#include <stdlib.h>
#include <string.h>
#include <pthread/qos.h>

static kern_return_t weicun_task_for_pid(int pid, mach_port_name_t *out) {
	return task_for_pid(mach_task_self(), pid, out);
}

// weicun_task_self 返回本进程 task 端口。插件注入到微信进程里时，
// 直接扫自身内存即可取钥，不需要 task_for_pid，也就不需要 sudo。
static mach_port_name_t weicun_task_self(void) {
	return mach_task_self();
}

static void weicun_dealloc_port(mach_port_name_t p) {
	if (p != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), p);
}

typedef struct {
	mach_vm_address_t addr;
	mach_vm_size_t size;
	int writable;
} weicun_region;

// 枚举可读区域；返回 malloc 的数组，*n 为个数。调用方 free。
static weicun_region *weicun_enum_regions(mach_port_name_t task, int *n) {
	mach_vm_address_t addr = 0;
	weicun_region *list = NULL;
	int cap = 0, count = 0;
	for (;;) {
		mach_vm_size_t size = 0;
		vm_region_basic_info_data_64_t info;
		mach_msg_type_number_t countinfo = VM_REGION_BASIC_INFO_COUNT_64;
		mach_port_t obj = MACH_PORT_NULL;
		kern_return_t kr = mach_vm_region(task, &addr, &size, VM_REGION_BASIC_INFO_64,
			(vm_region_info_t)&info, &countinfo, &obj);
		if (obj != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), obj);
		if (kr != KERN_SUCCESS) break;
		// 只要当前可读可写的区：跳过 __DATA_CONST 等只读页，避免 SIGBUS。
		int readable = (info.protection & VM_PROT_READ) != 0;
		int writable = (info.protection & VM_PROT_WRITE) != 0;
		if (readable && writable && size > 0 && size <= (mach_vm_size_t)512ULL*1024*1024) {
			if (count >= cap) {
				cap = cap == 0 ? 256 : cap * 2;
				list = realloc(list, (size_t)cap * sizeof(weicun_region));
			}
			list[count].addr = addr;
			list[count].size = size;
			list[count].writable = 1;
			count++;
		}
		addr += size;
		if (addr == 0) break; // wrap
	}
	*n = count;
	return list;
}

// mach_vm_read_overwrite：失败就跳过，绝不直接解引用目标进程指针。
static int weicun_read(mach_port_name_t task, mach_vm_address_t addr, void *buf, mach_vm_size_t n) {
	mach_vm_size_t outSz = 0;
	kern_return_t kr = mach_vm_read_overwrite(task, addr, n, (mach_vm_address_t)buf, &outSz);
	if (kr != KERN_SUCCESS || outSz < n) return -1;
	return 0;
}

static void weicun_set_low_priority(void) {
	pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
}
*/
import "C"

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"qqfarm-export/internal/importer"
)

// KeyScanProgress 回调扫描百分比（0-100）和一行简短说明（不含密钥）。
type KeyScanProgress func(pct int, note string)

const defaultKeyScanTimeout = 60 * time.Second

const (
	scanChunk   = 1 << 20 // 1 MiB
	scanOverlap = 96
	nearSalt    = 2048
)

var xKeyRe = regexp.MustCompile(`(?i)x'([0-9a-f]{64,192})'`)

// DiagnoseAttach 只读诊断：PID、task_for_pid、区域数、是否有 debugserver 崩溃记录提示。
func DiagnoseAttach(verbose bool) []string {
	var lines []string
	pid, err := FindWeChatPID()
	if err != nil {
		return []string{"诊断失败：" + err.Error()}
	}
	lines = append(lines, fmt.Sprintf("微信主进程 PID=%d", pid))

	var task C.mach_port_name_t
	kr := C.weicun_task_for_pid(C.int(pid), &task)
	if kr != C.KERN_SUCCESS {
		lines = append(lines, fmt.Sprintf("task_for_pid 失败：kern=0x%x（需要 root，且目标无 Hardened Runtime）", uint32(kr)))
		return lines
	}
	defer C.weicun_dealloc_port(task)
	lines = append(lines, "task_for_pid：成功（可做内存只读扫描，无需 ptrace）")

	var n C.int
	regs := C.weicun_enum_regions(task, &n)
	if regs == nil || n == 0 {
		lines = append(lines, "可读内存区域：0（异常）")
		return lines
	}
	defer C.free(unsafe.Pointer(regs))
	rw, ro := 0, 0
	var total uint64
	slice := unsafe.Slice(regs, int(n))
	for _, r := range slice {
		total += uint64(r.size)
		if r.writable != 0 {
			rw++
		} else {
			ro++
		}
	}
	lines = append(lines, fmt.Sprintf("可读区域：共 %d（RW=%d 其它=%d），合计约 %.1f MiB",
		int(n), rw, ro, float64(total)/(1<<20)))
	lines = append(lines, "说明：本机 debugserver 在 ptrace(PT_ATTACHEXC) 时会 SIGSEGV，故 lldb 断点方案不可用；请用内存扫描取钥（无需重新登录）。")
	if verbose {
		lines = append(lines, fmt.Sprintf("verbose：枚举完成，准备扫描请用默认备份或 -method mem"))
	}
	return lines
}

// ScanProcessKeys 扫描 pid 内存，对照 dbDir 下各库 HMAC，返回 KeyMatcher。
// 摘要不含密钥。verbose 打印进度到返回的 summary。
func ScanProcessKeys(pid int, dbDir string, verbose bool) (*importer.KeyMatcher, string, error) {
	files, err := importer.CollectDBFiles(dbDir)
	if err != nil {
		return nil, "", err
	}
	encN := 0
	salts := make([][]byte, 0, len(files))
	for _, f := range files {
		if f.Plain {
			continue
		}
		encN++
		sb, e := hex.DecodeString(f.Salt)
		if e == nil && len(sb) == importer.SaltSize {
			salts = append(salts, sb)
		}
	}
	if encN == 0 {
		return nil, "", fmt.Errorf("db_storage 下没有加密库")
	}
	m := importer.NewKeyMatcher(files)

	var task C.mach_port_name_t
	kr := C.weicun_task_for_pid(C.int(pid), &task)
	if kr != C.KERN_SUCCESS {
		return nil, "", fmt.Errorf("task_for_pid(%d) 失败 kern=0x%x（请用 sudo）", pid, uint32(kr))
	}
	defer C.weicun_dealloc_port(task)
	return scanKeysWithTask(context.Background(), defaultKeyScanTimeout, nil, task, pid, encN, salts, m, verbose)
}

// ScanSelfKeys 在「本进程」内存里取钥（插件注入微信时用）。无需 task_for_pid / sudo。
func ScanSelfKeys(dbDir string, verbose bool) (*importer.KeyMatcher, string, error) {
	return ScanSelfKeysCtx(context.Background(), dbDir, defaultKeyScanTimeout, nil, verbose)
}

// ScanSelfKeysCtx：先取 hook 捕获到的 enc key（最快最稳），没拿到再做有超时、
// 可取消、带进度、16 字节对齐、只扫可写区、低优先级的内存扫描。
func ScanSelfKeysCtx(ctx context.Context, dbDir string, timeout time.Duration, progress KeyScanProgress, verbose bool) (*importer.KeyMatcher, string, error) {
	files, err := importer.CollectDBFiles(dbDir)
	if err != nil {
		return nil, "", err
	}
	encN := 0
	salts := make([][]byte, 0, len(files))
	for _, f := range files {
		if f.Plain {
			continue
		}
		encN++
		sb, e := hex.DecodeString(f.Salt)
		if e == nil && len(sb) == importer.SaltSize {
			salts = append(salts, sb)
		}
	}
	if encN == 0 {
		return nil, "", fmt.Errorf("db_storage 下没有加密库")
	}
	m := importer.NewKeyMatcher(files)
	if timeout <= 0 {
		timeout = defaultKeyScanTimeout
	}
	task := C.weicun_task_self()
	return scanKeysWithTask(ctx, timeout, progress, task, os.Getpid(), encN, salts, m, verbose)
}

// scanKeysWithTask 是 ScanProcessKeys / ScanSelfKeys 的共用核心。
// 只扫可写区、16 字节对齐、用 2 轮 HMAC 校验、超时/取消、进度回调；
// 绝不跑 256000 轮 PBKDF2 慢路径。
func scanKeysWithTask(ctx context.Context, timeout time.Duration, progress KeyScanProgress,
	task C.mach_port_name_t, pid, encN int, salts [][]byte, m *importer.KeyMatcher, verbose bool) (*importer.KeyMatcher, string, error) {
	C.weicun_set_low_priority()
	if timeout <= 0 {
		timeout = defaultKeyScanTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var n C.int
	regs := C.weicun_enum_regions(task, &n)
	if regs == nil || n == 0 {
		return nil, "", fmt.Errorf("无法枚举内存区域")
	}
	defer C.free(unsafe.Pointer(regs))
	slice := unsafe.Slice(regs, int(n))

	var total uint64
	var rw []C.weicun_region
	for _, r := range slice {
		if r.writable == 0 {
			continue
		}
		rw = append(rw, r)
		total += uint64(r.size)
	}
	report := func(done uint64, note string) {
		if progress == nil {
			return
		}
		pct := 0
		if total > 0 {
			pct = int(done * 100 / total)
			if pct > 100 {
				pct = 100
			}
		}
		progress(pct, note)
	}
	report(0, fmt.Sprintf("可写区 %.1f MiB，开始扫描…", float64(total)/(1<<20)))

	var notes []string
	xHits, saltHits, nearOffers := 0, 0, 0
	var doneBytes uint64
	timedOut := false

	for _, r := range rw {
		if m.Unresolved() == 0 {
			break
		}
		if cctx.Err() != nil {
			timedOut = true
			break
		}
		sh, so, no, scanned := scanRegion(cctx, task, uint64(r.addr), uint64(r.size), salts, m)
		saltHits += sh
		nearOffers += no
		xHits += so
		doneBytes += scanned
		report(doneBytes, fmt.Sprintf("扫描中… salt命中=%d 候选窗=%d", saltHits, nearOffers))
	}
	notes = append(notes, fmt.Sprintf("salt_hits=%d near_offers=%d x_hits=%d after_near matched=%d/%d",
		saltHits, nearOffers, xHits, encN-m.Unresolved(), encN))

	// 若未全中：只在可写区再扫 x'...' 字面量（不再扫只读，避免拖慢）
	if m.Unresolved() > 0 && !timedOut && cctx.Err() == nil {
		before := m.Candidate
		for _, r := range rw {
			if m.Unresolved() == 0 || cctx.Err() != nil {
				break
			}
			offerXLiterals(cctx, task, uint64(r.addr), uint64(r.size), m)
		}
		notes = append(notes, fmt.Sprintf("x_literal_candidates+=%d matched=%d/%d",
			m.Candidate-before, encN-m.Unresolved(), encN))
	}

	if cctx.Err() != nil {
		timedOut = true
		notes = append(notes, "timeout_or_cancel")
	}
	report(total, "扫描结束")
	summary := fmt.Sprintf("pid=%d dbs=%d matched=%d verified_keys=%d candidates=%d (%s)",
		pid, encN, encN-m.Unresolved(), m.VerifiedKeys(), m.Candidate, strings.Join(notes, "; "))
	if verbose {
		summary += " [verbose]"
	}
	if m.VerifiedKeys() == 0 {
		if timedOut {
			return m, summary, fmt.Errorf("取钥超时（%s）：%s", timeout, summary)
		}
		return m, summary, fmt.Errorf("内存扫描未找到通过 HMAC 的密钥：%s", summary)
	}
	return m, summary, nil
}

func scanRegion(ctx context.Context, task C.mach_port_name_t, addr, size uint64, salts [][]byte, m *importer.KeyMatcher) (saltHits, xHits, offers int, scanned uint64) {
	buf := make([]byte, scanChunk+scanOverlap)
	for off := uint64(0); off < size; {
		if ctx.Err() != nil {
			return
		}
		n := uint64(scanChunk)
		if off+n > size {
			n = size - off
		}
		readN := n
		if off+n < size && n >= scanOverlap {
			readN = n + scanOverlap
			if off+readN > size {
				readN = size - off
			}
		}
		if weicunRead(task, addr+off, buf[:readN]) != nil {
			off += n
			scanned += n
			continue
		}
		data := buf[:readN]
		for _, salt := range salts {
			start := 0
			for {
				i := bytes.Index(data[start:], salt)
				if i < 0 {
					break
				}
				abs := int(i + start)
				saltHits++
				lo := abs - nearSalt
				if lo < 0 {
					lo = 0
				}
				hi := abs + importer.SaltSize + nearSalt
				if hi > len(data) {
					hi = len(data)
				}
				offers += offerWindows(data[lo:hi], m)
				start = abs + 1
				if m.Unresolved() == 0 {
					scanned += n
					return
				}
			}
		}
		xHits += offerXIn(data, m)
		off += n
		scanned += n
	}
	return
}

func offerXLiterals(ctx context.Context, task C.mach_port_name_t, addr, size uint64, m *importer.KeyMatcher) {
	buf := make([]byte, scanChunk+scanOverlap)
	for off := uint64(0); off < size; {
		if ctx.Err() != nil {
			return
		}
		n := uint64(scanChunk)
		if off+n > size {
			n = size - off
		}
		readN := n
		if off+n < size {
			readN = n + scanOverlap
			if off+readN > size {
				readN = size - off
			}
		}
		if weicunRead(task, addr+off, buf[:readN]) != nil {
			off += n
			continue
		}
		offerXIn(buf[:readN], m)
		if m.Unresolved() == 0 {
			return
		}
		off += n
	}
}

func offerXIn(data []byte, m *importer.KeyMatcher) int {
	ms := xKeyRe.FindAllSubmatch(data, -1)
	n := 0
	for _, mm := range ms {
		run := strings.ToLower(string(mm[1]))
		for start := 0; start+64 <= len(run); start += 32 {
			encHex := run[start : start+64]
			var saltHex string
			if start+96 <= len(run) {
				saltHex = run[start+64 : start+96]
			}
			k, err := hex.DecodeString(encHex)
			if err != nil || len(k) != 32 {
				continue
			}
			if !entropyOK(k) {
				continue
			}
			n += m.Offer(importer.KeyCandidate{Key: k, Salt: saltHex})
		}
	}
	return n
}

func offerWindows(window []byte, m *importer.KeyMatcher) int {
	n := 0
	// 16 字节对齐的 32B 窗口作 raw key；校验走 DeriveFromRawKey（2 轮 PBKDF2）。
	// 故意不做 passphrase 慢路径（256000 轮）——那是 0.1.3 卡住的根因。
	for i := 0; i+32 <= len(window); i += 16 {
		cand := window[i : i+32]
		if !entropyOK(cand) {
			continue
		}
		key := append([]byte(nil), cand...)
		n += m.Offer(importer.KeyCandidate{Key: key})
	}
	return n
}

func entropyOK(b []byte) bool {
	if len(b) != 32 {
		return false
	}
	allSame := true
	for i := 1; i < len(b); i++ {
		if b[i] != b[0] {
			allSame = false
			break
		}
	}
	if allSame {
		return false
	}
	var seen [256]byte
	uniq := 0
	for _, v := range b {
		if seen[v] == 0 {
			seen[v] = 1
			uniq++
		}
	}
	return uniq >= 8
}



func weicunRead(task C.mach_port_name_t, addr uint64, buf []byte) error {
	if len(buf) == 0 {
		return nil
	}
	if C.weicun_read(task, C.mach_vm_address_t(addr), unsafe.Pointer(&buf[0]), C.mach_vm_size_t(len(buf))) != 0 {
		return fmt.Errorf("mach_vm_read fail")
	}
	return nil
}
