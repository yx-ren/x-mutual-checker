#!/bin/bash
# X 关注清单（本地版）的 macOS 加载助手
DIR="$(cd "$(dirname "$0")" && pwd)/x-mutual-checker"

if [ ! -f "$DIR/manifest.json" ]; then
  echo "找不到插件文件夹：$DIR"
  echo "请确认本文件和 x-mutual-checker 文件夹放在一起。"
  read -n 1 -s -r -p "按任意键关闭"
  exit 1
fi

# 插件路径复制到剪贴板
printf '%s' "$DIR" | pbcopy

BROWSER=""
for app in "Google Chrome" "Microsoft Edge" "Brave Browser" "Chromium"; do
  if [ -d "/Applications/$app.app" ] || [ -d "$HOME/Applications/$app.app" ]; then
    open -a "$app" "chrome://extensions/"
    BROWSER="$app"
    break
  fi
done

# 在访达里选中插件文件夹，方便拖拽
open -R "$DIR"

echo
echo " =========================================================="
if [ -n "$BROWSER" ]; then
  echo "   已为你打开 $BROWSER 的扩展管理页 和 插件所在文件夹"
else
  echo "   没找到 Chrome / Edge，请先安装 Chrome，然后在地址栏输入 chrome://extensions"
fi
echo " =========================================================="
echo
echo "  X 关注清单（本地版）"
echo "  1. 在扩展管理页打开开发者模式，点「加载未打包的扩展程序」。"
echo "  2. 按 Cmd+Shift+G，再按 Cmd+V 粘贴已复制的目录路径。"
echo "     按回车定位到目录，然后点「选择」。"
echo "  3. 在工具栏拼图菜单里固定橙黄色勾选图标「X 关注清单（本地版）」。"
echo "     点这个图标就能打开关注清单。"
echo
echo "  注意：安装后不要删除或移动这个文件夹。"
echo
read -n 1 -s -r -p "按任意键关闭"
