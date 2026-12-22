#!/bin/bash
# 批量导出多个微信群里的「QQ经典农场」小程序分享链接（跨群按 uid 去重）
# 用法（直接运行即可，无需每次手动 sudo）：
#   1) 编辑同目录的 groups.txt（一行一个群名），然后运行：
#        ~/qqfarm-export/export-qqfarm-groups.sh
#   2) 或直接传群名参数（覆盖 groups.txt）：
#        ~/qqfarm-export/export-qqfarm-groups.sh "QQ农场互助群" "示例群2"
#   3) 指定输出文件路径：
#        OUT_FILE=~/Downloads/my-farm.txt ~/qqfarm-export/export-qqfarm-groups.sh
#   4) 透传主程序参数，例如强制忽略本地密钥缓存、重新扫描微信内存：
#        ~/qqfarm-export/export-qqfarm-groups.sh -no-cache
#        ~/qqfarm-export/export-qqfarm-groups.sh -keys-cache ~/.qqfarm-export/keys-cache.json
#   5) 时间范围：默认只提取最近 3 天内的群消息（分享链接超过 3 天即过期），可用 DAYS 或 -days 调整；
#      -days 0 表示不限时间、提取全部历史：
#        DAYS=7 ~/qqfarm-export/export-qqfarm-groups.sh
#        ~/qqfarm-export/export-qqfarm-groups.sh -days 0
#
# 去重规则：同一个 uid 只保留最近发送的那条消息对应的链接，历史旧链接会被丢弃。
#
# 密钥缓存：主程序会先校验 ~/.qqfarm-export/keys-cache.json（仅本机，权限 0600），
# 命中则直接解密导出，无需 sudo；缓存未命中或微信密钥已更新时，脚本会自动通过
# sudo 提权扫描一次微信内存并刷新密钥缓存。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BIN="$HERE/qqfarm-export"
GROUPS_FILE="${GROUPS_FILE:-$HERE/groups.txt}"

# 提取最近多少天内的群消息（默认 3；0 表示不限时间）
DAYS="${DAYS:-3}"

# 如不想用 groups.txt，也可以直接在这里写群名数组 WECHAT_GROUPS（非空时优先于 groups.txt）：
WECHAT_GROUPS=(
  # "QQ农场互助群"
  # "示例群2"
)

if [[ ! -x "$BIN" ]]; then
  echo "找不到可执行文件：$BIN" >&2
  exit 1
fi

REAL_USER="${SUDO_USER:-$(whoami)}"
REAL_HOME="$(eval echo "~$REAL_USER")"
OUT_FILE="${OUT_FILE:-$REAL_HOME/Downloads/qqfarm-share.txt}"

ARGS=(-out "$OUT_FILE")
GROUP_ARGS=()
EXTRA_ARGS=()
DAYS_EXPLICIT=0

# 需要带一个值的主程序选项：连同其后的值一起透传，避免把值（如 -days 3 里的 3）误当成群名
takes_value() {
  case "$1" in
    -days|--days|-keys-cache|--keys-cache|-out|--out|-groups-file|--groups-file|-group|--group) return 0 ;;
    *) return 1 ;;
  esac
}

# 以 - 开头的参数透传给主程序（如 -no-cache、-days 3、-days=3、-keys-cache 路径），其余视为群名
while [[ $# -gt 0 ]]; do
  case "$1" in
    -days|--days|-days=*|--days=*) DAYS_EXPLICIT=1 ;;
  esac
  if takes_value "$1"; then
    EXTRA_ARGS+=("$1")
    if [[ $# -ge 2 ]]; then
      EXTRA_ARGS+=("$2")
      shift 2
    else
      shift
    fi
  elif [[ "$1" == -- ]]; then
    shift
    while [[ $# -gt 0 ]]; do
      GROUP_ARGS+=("$1")
      shift
    done
  elif [[ "$1" == -* ]]; then
    EXTRA_ARGS+=("$1")
    shift
  else
    GROUP_ARGS+=("$1")
    shift
  fi
done

if [[ ${#GROUP_ARGS[@]} -gt 0 ]]; then
  for g in "${GROUP_ARGS[@]}"; do
    ARGS+=(-group "$g")
  done
elif [[ ${#WECHAT_GROUPS[@]} -gt 0 ]]; then
  for g in "${WECHAT_GROUPS[@]}"; do
    ARGS+=(-group "$g")
  done
elif [[ -f "$GROUPS_FILE" ]]; then
  ARGS+=(-groups-file "$GROUPS_FILE")
else
  echo "请先在 $GROUPS_FILE 里填入微信群名，或在命令行传入群名。" >&2
  exit 1
fi

if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
  ARGS+=("${EXTRA_ARGS[@]}")
fi

# 命令行未显式传 -days 时，按 DAYS（默认 3）附加
if [[ $DAYS_EXPLICIT -eq 0 ]]; then
  ARGS+=(-days "$DAYS")
fi

# 先以当前用户直接运行：命中本地密钥缓存时无需 sudo
set +e
"$BIN" "${ARGS[@]}"
STATUS=$?
set -e

if [[ $STATUS -eq 42 ]]; then
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "缓存未命中或密钥已更新，需要 sudo 扫描微信内存以刷新密钥缓存"
    ORIG_ARGS=()
    [[ ${#GROUP_ARGS[@]} -gt 0 ]] && ORIG_ARGS+=("${GROUP_ARGS[@]}")
    [[ ${#EXTRA_ARGS[@]} -gt 0 ]] && ORIG_ARGS+=("${EXTRA_ARGS[@]}")
    if [[ ${#ORIG_ARGS[@]} -gt 0 ]]; then
      exec sudo -E "$0" "${ORIG_ARGS[@]}"
    else
      exec sudo -E "$0"
    fi
  fi
fi

exit $STATUS
