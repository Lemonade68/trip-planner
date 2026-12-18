首尔旅行路线图 - 联网搜索本地启动版

Windows:
1. 解压缩整个 ZIP 到同一个文件夹。
2. 双击 Start_Windows.bat 开启；需要已安装 Python 3。
3. 浏览器会自动打开 http://127.0.0.1:8765/ 。保持命令窗口打开。
4. 点击「搜索 / 添加地点」，输入韩文店名、地址或英文地名，再点击搜索。
5. 如在原 HTML 中已有编辑，请先在原页面点击「导出我的 HTML」；可将导出的 HTML 改名为 planner.html 替换这里的 planner.html，再重启。不同打开地址的浏览器存储不共享。

macOS/Linux: 在解压目录运行 python3 start_planner.py
如果端口被占用：python start_planner.py --port 8766
退出：在启动窗口按 Ctrl+C。

直接双击 planner.html 也能使用离线地图和直接联网搜索；若浏览器限制跨域请求，推荐本地启动版。
本地启动版通过本机 HTTP 接口调用 Photon，并在失败或无结果时备用 Nominatim。仍需要能访问这些公共搜索服务的网络。
如果网络依然不可用，可以在搜索窗口使用「外部搜索结果导入」，粘贴搜索结果 JSON、包含坐标的地图链接，或经纬度。
搜索并不保证每一家韩国门店都收录。仅主动点击搜索时联网；无背景搜索。服务只监听 127.0.0.1，搜索结果保存在本地缓存，不上传行程。
Nominatim / Photon / OpenStreetMap contributors.
