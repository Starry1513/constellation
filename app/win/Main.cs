// 群星 Constellation · Windows 原生桌面壳（C# 5 / .NET Framework 4.8，零额外运行时依赖）
// 对标 Mac 版 app/mac/main.swift：
//   - 右下角托盘常驻 + Win11 亚克力磨砂 WebView2 小窗（支持 mini / normal / large）
//   - 屏幕顶部居中贴边隐藏「群星灵动岛」小窗（WPF 无焦点深空玻璃胶囊：媒体播控 + Handoff 接力 + 单应用独立窗 + B站链接胶囊）
//   - 深空玻璃交互通知卡片（配对接受/拒绝、发现设备配对、LocalSend 接收/拒收、点击直达面板）
//   - 托管 node hub.js（父进程退出自动跟随、挂了自动重启、切后台自动拉取 WebDAV、保留热重载）
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Forms;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Xml;

#if HAS_WEBVIEW2
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
#endif

namespace StarryConstellation
{
    internal static class Native
    {
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
        [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr h, int n);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr64(IntPtr h, int n, IntPtr v);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong32(IntPtr h, int n);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] private static extern int SetWindowLong32(IntPtr h, int n, int v);
        [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
        [StructLayout(LayoutKind.Sequential)] public struct MARGINS { public int l, r, t, b; }
        [DllImport("dwmapi.dll")] public static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref MARGINS m);

        public static void Attr(IntPtr h, int a, int v)
        {
            try { DwmSetWindowAttribute(h, a, ref v, 4); } catch { }
        }

        public static void Extend(IntPtr h, int all)
        {
            try
            {
                MARGINS m = new MARGINS();
                m.l = all; m.r = all; m.t = all; m.b = all;
                DwmExtendFrameIntoClientArea(h, ref m);
            }
            catch { }
        }

        public static void MakeNoActivateTool(IntPtr h)
        {
            if (h == IntPtr.Zero) return;
            const int GWL_EXSTYLE = -20;
            const long WS_EX_TOOLWINDOW = 0x00000080L;
            const long WS_EX_NOACTIVATE = 0x08000000L;
            try
            {
                if (IntPtr.Size == 8)
                {
                    long cur = GetWindowLongPtr64(h, GWL_EXSTYLE).ToInt64();
                    SetWindowLongPtr64(h, GWL_EXSTYLE, new IntPtr(cur | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE));
                }
                else
                {
                    int cur = GetWindowLong32(h, GWL_EXSTYLE);
                    SetWindowLong32(h, GWL_EXSTYLE, cur | (int)WS_EX_TOOLWINDOW | (int)WS_EX_NOACTIVATE);
                }
            }
            catch { }
        }
    }

    internal static class JsonUtil
    {
        private static JavaScriptSerializer NewSer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = 16 * 1024 * 1024;
            return s;
        }

        public static Dictionary<string, object> ParseDict(string json)
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            try { return NewSer().Deserialize<Dictionary<string, object>>(json); }
            catch { return null; }
        }

        public static string Stringify(object obj)
        {
            try { return NewSer().Serialize(obj); }
            catch { return "{}"; }
        }

        public static string Str(Dictionary<string, object> d, string key, string defVal)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return defVal;
            string s = Convert.ToString(v);
            return string.IsNullOrEmpty(s) ? defVal : s;
        }

        public static bool Bool(Dictionary<string, object> d, string key, bool defVal)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return defVal;
            if (v is bool) return (bool)v;
            bool b;
            return bool.TryParse(Convert.ToString(v), out b) ? b : defVal;
        }

        public static int Int(Dictionary<string, object> d, string key, int defVal)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return defVal;
            int n;
            return int.TryParse(Convert.ToString(v), out n) ? n : defVal;
        }

        public static Dictionary<string, object> Dict(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v)) return null;
            return v as Dictionary<string, object>;
        }
    }

    internal sealed class HttpResult
    {
        public int Id;
        public string Body;
        public string Error;
    }

    internal sealed class AsyncHttp
    {
        private int _seq;
        private readonly Dictionary<int, Action<string, string>> _cbs = new Dictionary<int, Action<string, string>>();
        private readonly ConcurrentQueue<HttpResult> _queue = new ConcurrentQueue<HttpResult>();

        public void Request(string url, object jsonBody, Action<string, string> onDone, int timeoutMs)
        {
            int id = Interlocked.Increment(ref _seq);
            if (onDone != null) _cbs[id] = onDone;
            string payload = jsonBody != null ? JsonUtil.Stringify(jsonBody) : null;
            ThreadPool.QueueUserWorkItem(delegate
            {
                HttpResult r = new HttpResult { Id = id };
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                    req.Proxy = null;
                    req.Timeout = timeoutMs;
                    req.ReadWriteTimeout = timeoutMs;
                    req.Headers.Add("X-Starry", "1");
                    if (payload != null)
                    {
                        req.Method = "POST";
                        req.ContentType = "application/json; charset=utf-8";
                        byte[] bytes = Encoding.UTF8.GetBytes(payload);
                        req.ContentLength = bytes.Length;
                        using (Stream s = req.GetRequestStream()) { s.Write(bytes, 0, bytes.Length); }
                    }
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        r.Body = sr.ReadToEnd();
                    }
                }
                catch (WebException we)
                {
                    try
                    {
                        if (we.Response != null)
                        {
                            using (StreamReader sr = new StreamReader(we.Response.GetResponseStream(), Encoding.UTF8))
                            {
                                r.Body = sr.ReadToEnd();
                            }
                        }
                        else r.Error = we.Message;
                    }
                    catch { r.Error = we.Message; }
                }
                catch (Exception ex)
                {
                    r.Error = ex.Message;
                }
                _queue.Enqueue(r);
            });
        }

        public void Pump(Action<string> log)
        {
            HttpResult r;
            while (_queue.TryDequeue(out r))
            {
                Action<string, string> cb;
                if (_cbs.TryGetValue(r.Id, out cb))
                {
                    _cbs.Remove(r.Id);
                    try { cb(r.Body, r.Error); }
                    catch (Exception ex) { log("异步回调出错：" + ex.Message); }
                }
            }
        }
    }

    internal sealed class GlassForm : Form
    {
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x0083 && m.WParam != IntPtr.Zero) { m.Result = IntPtr.Zero; return; }
            if (m.Msg == 0x0084) { m.Result = (IntPtr)1; return; }
            base.WndProc(ref m);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x80; // WS_EX_TOOLWINDOW
                return cp;
            }
        }
    }

    internal sealed class WebViewHost
    {
        public bool Fallback { get; private set; }
        public bool Loaded { get; set; }
        public DateTime? NavRetryAt { get; set; }

#if HAS_WEBVIEW2
        private WebView2 _wv;
#endif
        private readonly string _baseUrl;
        private readonly Action<string> _log;
        private readonly Action<string> _onMessage;

        public WebViewHost(Form host, string root, string dataDir, string baseUrl, Action<string> log, Action<string> onMessage)
        {
            _baseUrl = baseUrl;
            _log = log;
            _onMessage = onMessage;
#if HAS_WEBVIEW2
            try
            {
                string wvDir = Path.Combine(root, "app", "webview2");
                CoreWebView2Environment.SetLoaderDllFolderPath(wvDir);
                WebView2 wv = new WebView2();
                CoreWebView2CreationProperties cp = new CoreWebView2CreationProperties();
                cp.UserDataFolder = Path.Combine(dataDir, "webview");
                wv.CreationProperties = cp;
                wv.DefaultBackgroundColor = System.Drawing.Color.Transparent;
                wv.Dock = DockStyle.Fill;
                host.Controls.Add(wv);
                wv.CoreWebView2InitializationCompleted += delegate(object s, CoreWebView2InitializationCompletedEventArgs e)
                {
                    if (!e.IsSuccess)
                    {
                        _log("WebView2 初始化失败：" + e.InitializationException);
                        Fallback = true;
                        return;
                    }
                    CoreWebView2 c = wv.CoreWebView2;
                    c.Settings.IsStatusBarEnabled = false;
                    c.Settings.IsZoomControlEnabled = false;
                    c.NewWindowRequested += delegate(object s2, CoreWebView2NewWindowRequestedEventArgs e2)
                    {
                        e2.Handled = true;
                        StarryApp.OpenExternal(e2.Uri);
                    };
                    c.WebMessageReceived += delegate(object s2, CoreWebView2WebMessageReceivedEventArgs e2)
                    {
                        string msg = "";
                        try { msg = e2.TryGetWebMessageAsString(); } catch { }
                        if (!string.IsNullOrEmpty(msg)) _onMessage(msg);
                    };
                    c.NavigationCompleted += delegate(object s2, CoreWebView2NavigationCompletedEventArgs e2)
                    {
                        if (!e2.IsSuccess) NavRetryAt = DateTime.Now;
                    };
                    _log("WebView2 就绪");
                };
                _wv = wv;
                _log("WebView2 已加载");
            }
            catch (Exception ex)
            {
                _log("WebView2 加载失败，改用浏览器窗口：" + ex.Message);
                Fallback = true;
            }
#else
            Fallback = true;
            _log("未包含 WebView2 引用，改用浏览器窗口");
#endif
        }

        public void LoadPage()
        {
#if HAS_WEBVIEW2
            if (_wv != null && !Fallback)
            {
                _wv.Source = new Uri(_baseUrl + "/?app=1&t=" + DateTime.Now.Ticks);
                Loaded = true;
            }
#endif
        }

        public void NotifyShown(string notifyUrl)
        {
#if HAS_WEBVIEW2
            if (_wv != null && _wv.CoreWebView2 != null)
            {
                try
                {
                    _wv.CoreWebView2.PostWebMessageAsString("shown");
                    if (!string.IsNullOrEmpty(notifyUrl))
                    {
                        Dictionary<string, object> p = new Dictionary<string, object>();
                        p["type"] = "notify";
                        p["url"] = notifyUrl;
                        _wv.CoreWebView2.PostWebMessageAsJson(JsonUtil.Stringify(p));
                    }
                }
                catch { }
            }
#endif
        }
    }

    internal sealed class HubManager
    {
        private readonly string _root;
        private readonly int _port;
        private readonly string _baseUrl;
        private readonly Action<string> _log;
        private readonly string _nodePath;
        private readonly List<DateTime> _starts = new List<DateTime>();
        private Process _proc;
        public bool Online { get; set; }

        public HubManager(string root, int port, string baseUrl, Action<string> log)
        {
            _root = root;
            _port = port;
            _baseUrl = baseUrl;
            _log = log;
            _nodePath = FindNode(root);
        }

        private static string FindNode(string root)
        {
            string local = Path.Combine(root, "runtime", "node.exe");
            if (File.Exists(local)) return local;
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string cand = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(cand)) return cand;
                }
                catch { }
            }
            string[] common = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe")
            };
            foreach (string p in common) if (File.Exists(p)) return p;
            return null;
        }

        public bool IsAlive()
        {
            try
            {
                HttpWebRequest r = (HttpWebRequest)WebRequest.Create(_baseUrl + "/api/settings");
                r.Timeout = 1000;
                r.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)r.GetResponse()) { return true; }
            }
            catch { return false; }
        }

        private void KillPortNode()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("netstat.exe", "-ano -p TCP");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                using (Process p = Process.Start(psi))
                {
                    string output = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(3000);
                    Match m = Regex.Match(output, ":" + _port + @"\s+\S+\s+LISTENING\s+(\d+)\s*$", RegexOptions.Multiline);
                    if (m.Success)
                    {
                        int pid = int.Parse(m.Groups[1].Value);
                        Process op = Process.GetProcessById(pid);
                        if (op != null && string.Equals(op.ProcessName, "node", StringComparison.OrdinalIgnoreCase))
                        {
                            _log("结束占用端口的旧中台 pid=" + pid);
                            op.Kill();
                            Thread.Sleep(500);
                        }
                    }
                }
            }
            catch { }
        }

        public void Start()
        {
            if (IsAlive()) { Online = true; return; }
            if (string.IsNullOrEmpty(_nodePath)) { _log("找不到 node.exe"); return; }
            KillPortNode();
            DateTime now = DateTime.Now;
            _starts.RemoveAll(delegate(DateTime t) { return (now - t).TotalSeconds >= 60; });
            _starts.Add(now);
            if (_starts.Count > 5) { _log("中台反复崩溃，暂停自动重启"); return; }
            try
            {
                string logPath = Path.Combine(_root, "hub.log");
                string comspec = Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe";
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = comspec;
                psi.Arguments = "/d /s /c \"\"" + _nodePath + "\" hub.js >> \"" + logPath + "\" 2>&1\"";
                psi.WorkingDirectory = _root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardInput = true;
                psi.EnvironmentVariables["STARRY_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();
                _proc = Process.Start(psi);
                _log("中台已启动 pid=" + _proc.Id + " parent=" + Process.GetCurrentProcess().Id);
            }
            catch (Exception ex)
            {
                _log("中台启动失败：" + ex.Message);
            }
        }

        public void Stop()
        {
            if (_proc != null)
            {
                try { _proc.StandardInput.Close(); } catch { }
                try { if (!_proc.HasExited) _proc.Kill(); } catch { }
                _proc = null;
                _log("中台已停止");
            }
            KillPortNode();
            Online = false;
        }

        public void ResetThrottle() { _starts.Clear(); }

        public bool CheckAndRestart()
        {
            if (_proc != null && _proc.HasExited)
            {
                int code = 0;
                try { code = _proc.ExitCode; } catch { }
                _log("中台退出了（code " + code + "），重启");
                _proc = null;
                Online = false;
                Start();
                return true;
            }
            return false;
        }

        public bool HasProcess { get { return _proc != null; } }
    }

    internal sealed class IslandHud
    {
        private readonly string _root;
        private readonly double _fallbackScale;
        private readonly Action<string, string, string, string> _onControl;
        private readonly Action _onOpenPanel;
        private readonly Action _onDisable;
        private readonly Action<string[]> _onImportVoiceFiles;
        private readonly Action _onPickVoiceFiles;
        private readonly Action<string> _onOpenVoicePage;
        private readonly Action<string> _log;

        private Window _win;
        private readonly Dictionary<string, BitmapImage> _imgCache = new Dictionary<string, BitmapImage>();
        private readonly BrushConverter _bc = new BrushConverter();

        private Border _peekBox, _expBox, _appIconBox, _clipIconBox, _voiceProgTrack, _voiceProgBar;
        private FrameworkElement _mainLayer, _clipLayer, _voiceLayer, _voiceDropLayer;
        private System.Windows.Shapes.Ellipse _peekDot;
        private TextBlock _peekVoiceTxt, _titleTxt, _subTxt, _clipTitle, _clipSub;
        private TextBlock _voiceTitle, _voiceMeta, _voicePreview, _dropTitle, _dropSub;
        private UIElement _mediaBar, _voiceRunBtns, _voiceDoneBtns;
        private System.Windows.Shapes.Path _playIcon;
        private System.Windows.Controls.Button _btnClipGo;

        private System.Windows.Forms.Timer _collapseTimer;
        private System.Windows.Forms.Timer _feedbackTimer;

        public bool Enabled { get; set; }
        public bool Polling { get; set; }
        public bool VoiceBusy { get { return _hasVoiceActive; } }
        private bool _expanded;
        private bool _hovering;
        private bool _dragging;
        private bool _visible;
        private string _curDevice = "";
        private string _curPkg = "";
        private string _curFgPkg = "";
        private string _lastTitle = "";
        private string _lastClipKey = "";
        private string _clipUrl = "";
        private string _clipPkg = "";
        private bool _hasClip;
        private bool _hasVoiceActive;
        private bool _hasVoiceFreshDone;
        private bool _preferMediaWhileVoice;
        private string _voiceActiveId = "";
        private string _voiceDoneId = "";
        private string _voiceDoneText = "";
        private string _lastPoppedDoneId = "";
        private string _normalSub = "";
        private DateTime _feedbackUntil = DateTime.MinValue;

        private static readonly HashSet<string> AudioExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".mp3", ".m4a", ".wav", ".aac", ".ogg", ".opus", ".flac", ".amr", ".3gp", ".wma", ".webm", ".mp4", ".mkv", ".mov"
        };

        private const string IslandXaml =
@"<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
        xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
        WindowStyle='None' AllowsTransparency='True' Background='Transparent'
        Topmost='True' ShowInTaskbar='False' ShowActivated='False' ResizeMode='NoResize'
        AllowDrop='True'
        Width='156' Height='24' UseLayoutRounding='True' SnapsToDevicePixels='True'
        FontFamily='Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI'>
  <Window.Resources>
    <Style x:Key='MediaBtn' TargetType='Button'>
      <Setter Property='Width' Value='28'/>
      <Setter Property='Height' Value='28'/>
      <Setter Property='Margin' Value='3,0'/>
      <Setter Property='Cursor' Value='Hand'/>
      <Setter Property='Focusable' Value='False'/>
      <Setter Property='Foreground' Value='#F3F5FF'/>
      <Setter Property='Background' Value='#1CFFFFFF'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='14' Background='{TemplateBinding Background}' BorderBrush='#1AFFFFFF' BorderThickness='0.8'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='Background' Value='#33FFFFFF'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.78'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key='PlayBtn' TargetType='Button' BasedOn='{StaticResource MediaBtn}'>
      <Setter Property='Width' Value='30'/>
      <Setter Property='Height' Value='30'/>
      <Setter Property='Background' Value='#EBFA7399'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='15' Background='{TemplateBinding Background}'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='Background' Value='#FFFB86A8'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.82'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key='ChipBtn' TargetType='Button'>
      <Setter Property='Height' Value='26'/>
      <Setter Property='Padding' Value='10,0'/>
      <Setter Property='Margin' Value='0,0,6,0'/>
      <Setter Property='Cursor' Value='Hand'/>
      <Setter Property='Focusable' Value='False'/>
      <Setter Property='Foreground' Value='#FFFFFF'/>
      <Setter Property='FontSize' Value='11'/>
      <Setter Property='FontWeight' Value='SemiBold'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='13' Background='{TemplateBinding Background}' BorderBrush='#26FFFFFF' BorderThickness='0.8' Padding='{TemplateBinding Padding}'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='BorderBrush' Value='#59FFD98A'/><Setter TargetName='bd' Property='Opacity' Value='0.95'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.75'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key='AppIconBtn' TargetType='Button'>
      <Setter Property='Width' Value='28'/>
      <Setter Property='Height' Value='28'/>
      <Setter Property='Margin' Value='4,0,0,0'/>
      <Setter Property='Cursor' Value='Hand'/>
      <Setter Property='Focusable' Value='False'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='7' BorderBrush='#38FFFFFF' BorderThickness='0.8' Background='#16FFFFFF' ClipToBounds='True'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='BorderBrush' Value='#99C9A7FF'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.75'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Grid x:Name='RootGrid' Background='{x:Null}' AllowDrop='True' VerticalAlignment='Top' HorizontalAlignment='Center'>
    <Border x:Name='PeekBox' Width='136' Height='14' VerticalAlignment='Top' HorizontalAlignment='Center'
            CornerRadius='0,0,9,9' Background='#F00D101B' BorderBrush='#30FFFFFF' BorderThickness='1,0,1,1' Cursor='Hand' Visibility='Visible'>
      <Border.Effect><DropShadowEffect BlurRadius='10' ShadowDepth='2' Opacity='0.45' Color='#000000'/></Border.Effect>
      <StackPanel Orientation='Horizontal' HorizontalAlignment='Center' VerticalAlignment='Center'>
        <Ellipse x:Name='PeekDot' Width='6' Height='6' Fill='#C9A7FF' Margin='0,0,6,0'/>
        <Border Width='44' Height='3' CornerRadius='1.5' Background='#70FFFFFF'/>
        <TextBlock x:Name='PeekVoiceTxt' Text='' Foreground='#FFD98A' FontSize='9.5' FontWeight='SemiBold' Margin='6,0,0,0' VerticalAlignment='Center' Visibility='Collapsed'/>
      </StackPanel>
    </Border>
    <Border x:Name='ExpBox' Width='540' Height='94' Margin='10,6,10,16' VerticalAlignment='Top' HorizontalAlignment='Center'
            CornerRadius='22' Background='#F20D101C' BorderBrush='#30FFFFFF' BorderThickness='1' Visibility='Collapsed'>
      <Border.Effect><DropShadowEffect BlurRadius='22' ShadowDepth='6' Opacity='0.58' Color='#000000'/></Border.Effect>
      <Grid Margin='14,9,14,9'>
        <Grid x:Name='MainLayer'>
          <Grid.RowDefinitions>
            <RowDefinition Height='34'/>
            <RowDefinition Height='9'/>
            <RowDefinition Height='30'/>
          </Grid.RowDefinitions>
          <Grid Grid.Row='0'>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width='34'/>
              <ColumnDefinition Width='*'/>
              <ColumnDefinition Width='Auto'/>
            </Grid.ColumnDefinitions>
            <Border x:Name='AppIconBox' Grid.Column='0' Width='28' Height='28' CornerRadius='7' BorderBrush='#38FFFFFF' BorderThickness='0.8' Background='#18FFFFFF' VerticalAlignment='Center' HorizontalAlignment='Left' RenderOptions.BitmapScalingMode='HighQuality'/>
            <StackPanel Grid.Column='1' VerticalAlignment='Center' Margin='4,0,8,0'>
              <TextBlock x:Name='TitleTxt' Text='群星灵动岛' Foreground='#F6F8FF' FontSize='12.5' FontWeight='SemiBold' TextTrimming='CharacterEllipsis'/>
              <TextBlock x:Name='SubTxt' Text='悬停即可控播、跨端接力、单窗或拖入音频转写' Foreground='#AEB7CE' FontSize='10.5' TextTrimming='CharacterEllipsis' Margin='0,1,0,0'/>
            </StackPanel>
            <StackPanel x:Name='MediaBar' Grid.Column='2' Orientation='Horizontal' VerticalAlignment='Center'>
              <Button x:Name='BtnPrev' Style='{StaticResource MediaBtn}' ToolTip='上一首 / 上一个'><Path Data='M6,6 H8 V18 H6 Z M9.5,12 L18,18 V6 Z' Fill='#FFFFFF' Width='11' Height='11' Stretch='Uniform'/></Button>
              <Button x:Name='BtnPlay' Style='{StaticResource PlayBtn}' ToolTip='播放 / 暂停'><Path x:Name='PlayIcon' Data='M8,5 V19 L19,12 Z' Fill='#FFFFFF' Width='12' Height='12' Stretch='Uniform'/></Button>
              <Button x:Name='BtnNext' Style='{StaticResource MediaBtn}' ToolTip='下一首 / 下一个'><Path Data='M16,6 H18 V18 H16 Z M6,18 L14.5,12 L6,6 Z' Fill='#FFFFFF' Width='11' Height='11' Stretch='Uniform'/></Button>
              <Button x:Name='BtnVolDown' Style='{StaticResource MediaBtn}' ToolTip='降低手机音量'><Path Data='M11,5 L6,9 H2 V15 H6 L11,19 Z M15,10 A3,3 0 0 1 15,14' Stroke='#FFFFFF' StrokeThickness='1.7' Fill='Transparent' Width='12' Height='12' Stretch='Uniform'/></Button>
              <Button x:Name='BtnVolUp' Style='{StaticResource MediaBtn}' ToolTip='提高手机音量'><Path Data='M11,5 L6,9 H2 V15 H6 L11,19 Z M15,9 A4,4 0 0 1 15,15 M18,7 A7,7 0 0 1 18,17' Stroke='#FFFFFF' StrokeThickness='1.7' Fill='Transparent' Width='13' Height='13' Stretch='Uniform'/></Button>
            </StackPanel>
          </Grid>
          <Border Grid.Row='1' Height='1' Background='#1AFFFFFF' VerticalAlignment='Center'/>
          <Grid Grid.Row='2'>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width='Auto'/>
              <ColumnDefinition Width='*'/>
              <ColumnDefinition Width='Auto'/>
            </Grid.ColumnDefinitions>
            <StackPanel Grid.Column='0' Orientation='Horizontal' VerticalAlignment='Center'>
              <Button x:Name='BtnToPhone' Style='{StaticResource ChipBtn}' Background='#5E6366F1' ToolTip='Handoff：把 Windows 当前浏览器标签页推送到手机打开'>
                <StackPanel Orientation='Horizontal' VerticalAlignment='Center'>
                  <Path Data='M7,2 H17 A2,2 0 0 1 19,4 V20 A2,2 0 0 1 17,22 H7 A2,2 0 0 1 5,20 V4 A2,2 0 0 1 7,2 Z M11,18 H13' Stroke='#FFFFFF' StrokeThickness='1.8' Fill='Transparent' Width='11' Height='11' Stretch='Uniform' Margin='0,0,5,0'/>
                  <TextBlock Text='推手机' VerticalAlignment='Center'/>
                </StackPanel>
              </Button>
              <Button x:Name='BtnToPc' Style='{StaticResource ChipBtn}' Background='#5410B981' ToolTip='Handoff：把手机正在看的视频/浏览器页面/剪贴板链接接力到电脑打开'>
                <StackPanel Orientation='Horizontal' VerticalAlignment='Center'>
                  <Path Data='M3,5 H21 V16 H3 Z M1,19 H23' Stroke='#FFFFFF' StrokeThickness='1.8' Fill='Transparent' Width='12' Height='11' Stretch='Uniform' Margin='0,0,5,0'/>
                  <TextBlock Text='接力来' VerticalAlignment='Center'/>
                </StackPanel>
              </Button>
              <Button x:Name='BtnMirrorCur' Style='{StaticResource ChipBtn}' Background='#24FFFFFF' ToolTip='单应用独立窗口打开手机当前 App（scrcpy --new-display，不占手机屏）'>
                <StackPanel Orientation='Horizontal' VerticalAlignment='Center'>
                  <Path Data='M3,4 H16 V15 H3 Z M8,9 H21 V20 H8 Z' Stroke='#FFFFFF' StrokeThickness='1.8' Fill='Transparent' Width='12' Height='11' Stretch='Uniform' Margin='0,0,5,0'/>
                  <TextBlock Text='单窗' VerticalAlignment='Center'/>
                </StackPanel>
              </Button>
              <Button x:Name='BtnVoice' Style='{StaticResource ChipBtn}' Background='#668B5CF6' Margin='0' ToolTip='选择音频导入 Subtitle Edit 自动转写并归档目录（也可直接拖音频到此顶栏）'>
                <StackPanel Orientation='Horizontal' VerticalAlignment='Center'>
                  <Path Data='M9,3 A3,3 0 0 1 15,3 V11 A3,3 0 0 1 9,11 Z M5,10 A7,7 0 0 0 19,10 M12,17 V21 M9,21 H15' Stroke='#FFFFFF' StrokeThickness='1.8' Fill='Transparent' Width='11' Height='11' Stretch='Uniform' Margin='0,0,5,0'/>
                  <TextBlock Text='转写' VerticalAlignment='Center'/>
                </StackPanel>
              </Button>
            </StackPanel>
            <StackPanel Grid.Column='2' Orientation='Horizontal' VerticalAlignment='Center'>
              <Button x:Name='BtnAppWx' Style='{StaticResource AppIconBtn}' ToolTip='独立窗口打开微信（不抢占手机屏）'><Border x:Name='ImgWx' Width='26' Height='26' CornerRadius='6.2' RenderOptions.BitmapScalingMode='HighQuality'/></Button>
              <Button x:Name='BtnAppXhs' Style='{StaticResource AppIconBtn}' ToolTip='独立窗口打开小红书（不抢占手机屏）'><Border x:Name='ImgXhs' Width='26' Height='26' CornerRadius='6.2' RenderOptions.BitmapScalingMode='HighQuality'/></Button>
              <Button x:Name='BtnAppBili' Style='{StaticResource AppIconBtn}' ToolTip='独立窗口打开哔哩哔哩（不抢占手机屏）'><Border x:Name='ImgBili' Width='26' Height='26' CornerRadius='6.2' RenderOptions.BitmapScalingMode='HighQuality'/></Button>
              <Button x:Name='BtnAppDy' Style='{StaticResource AppIconBtn}' ToolTip='独立窗口打开抖音（不抢占手机屏）'><Border x:Name='ImgDy' Width='26' Height='26' CornerRadius='6.2' RenderOptions.BitmapScalingMode='HighQuality'/></Button>
              <Button x:Name='BtnAppZh' Style='{StaticResource AppIconBtn}' ToolTip='独立窗口打开知乎（不抢占手机屏）'><Border x:Name='ImgZh' Width='26' Height='26' CornerRadius='6.2' RenderOptions.BitmapScalingMode='HighQuality'/></Button>
            </StackPanel>
          </Grid>
        </Grid>
        <Grid x:Name='ClipLayer' Visibility='Collapsed'>
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width='40'/>
            <ColumnDefinition Width='*'/>
            <ColumnDefinition Width='Auto'/>
          </Grid.ColumnDefinitions>
          <Border x:Name='ClipIconBox' Grid.Column='0' Width='34' Height='34' CornerRadius='9' BorderBrush='#66FB7299' BorderThickness='1' Background='#18FFFFFF' VerticalAlignment='Center' HorizontalAlignment='Left' RenderOptions.BitmapScalingMode='HighQuality'/>
          <StackPanel Grid.Column='1' VerticalAlignment='Center' Margin='6,0,10,0'>
            <TextBlock x:Name='ClipTitle' Text='检测到 B站链接' Foreground='#FFFFFF' FontSize='13' FontWeight='SemiBold' TextTrimming='CharacterEllipsis'/>
            <TextBlock x:Name='ClipSub' Text='点击直接跳转哔哩哔哩' Foreground='#B4BFD6' FontSize='11' TextTrimming='CharacterEllipsis' Margin='0,2,0,0'/>
          </StackPanel>
          <StackPanel Grid.Column='2' Orientation='Horizontal' VerticalAlignment='Center'>
            <Button x:Name='BtnClipGo' Style='{StaticResource ChipBtn}' Background='#F0FB7299' Padding='12,0' Height='28' Content='打开 B站'/>
            <Button x:Name='BtnClipDismiss' Style='{StaticResource MediaBtn}' Width='26' Height='26' Margin='2,0,0,0' ToolTip='收起'>
              <TextBlock Text='×' FontSize='15' Foreground='#E6ECF8' Margin='0,-2,0,0'/>
            </Button>
          </StackPanel>
        </Grid>
        <Grid x:Name='VoiceLayer' Visibility='Collapsed'>
          <Grid.RowDefinitions>
            <RowDefinition Height='34'/>
            <RowDefinition Height='12'/>
            <RowDefinition Height='26'/>
          </Grid.RowDefinitions>
          <Grid Grid.Row='0'>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width='34'/>
              <ColumnDefinition Width='*'/>
              <ColumnDefinition Width='Auto'/>
            </Grid.ColumnDefinitions>
            <Border Grid.Column='0' Width='28' Height='28' CornerRadius='8' Background='#33C9A7FF' BorderBrush='#66C9A7FF' BorderThickness='1' VerticalAlignment='Center' HorizontalAlignment='Left'>
              <Path Data='M9,3 A3,3 0 0 1 15,3 V11 A3,3 0 0 1 9,11 Z M5,10 A7,7 0 0 0 19,10 M12,17 V21 M9,21 H15' Stroke='#E5D4FF' StrokeThickness='1.9' Fill='Transparent' Width='14' Height='14' Stretch='Uniform'/>
            </Border>
            <StackPanel Grid.Column='1' VerticalAlignment='Center' Margin='4,0,8,0'>
              <TextBlock x:Name='VoiceTitle' Text='录音转写中' Foreground='#F6F8FF' FontSize='12.5' FontWeight='SemiBold' TextTrimming='CharacterEllipsis'/>
              <TextBlock x:Name='VoiceMeta' Text='Subtitle Edit Faster-Whisper-XXL' Foreground='#FFD98A' FontSize='10.5' TextTrimming='CharacterEllipsis' Margin='0,1,0,0'/>
            </StackPanel>
            <StackPanel x:Name='VoiceRunBtns' Grid.Column='2' Orientation='Horizontal' VerticalAlignment='Center'>
              <Button x:Name='BtnVoiceOpen' Style='{StaticResource ChipBtn}' Background='#36C9A7FF' Content='打开页'/>
              <Button x:Name='BtnVoiceCancel' Style='{StaticResource ChipBtn}' Background='#3DFF6B6B' Content='取消'/>
              <Button x:Name='BtnVoiceToMain' Style='{StaticResource ChipBtn}' Background='#20FFFFFF' Margin='0' Content='媒体'/>
            </StackPanel>
            <StackPanel x:Name='VoiceDoneBtns' Grid.Column='2' Orientation='Horizontal' VerticalAlignment='Center' Visibility='Collapsed'>
              <Button x:Name='BtnVoiceCopy' Style='{StaticResource ChipBtn}' Background='#CC8B5CF6' Content='复制全文'/>
              <Button x:Name='BtnVoiceDir' Style='{StaticResource ChipBtn}' Background='#24FFFFFF' Content='目录'/>
              <Button x:Name='BtnVoiceView' Style='{StaticResource ChipBtn}' Background='#24FFFFFF' Content='查看'/>
              <Button x:Name='BtnVoiceDismiss' Style='{StaticResource MediaBtn}' Width='24' Height='24' Margin='0' ToolTip='收起'>
                <TextBlock Text='×' FontSize='14' Foreground='#E6ECF8' Margin='0,-2,0,0'/>
              </Button>
            </StackPanel>
          </Grid>
          <Border x:Name='VoiceProgTrack' Grid.Row='1' Height='5' CornerRadius='2.5' Background='#22FFFFFF' VerticalAlignment='Center'>
            <Border x:Name='VoiceProgBar' Width='24' Height='5' CornerRadius='2.5' HorizontalAlignment='Left' Background='#FFC9A7FF'/>
          </Border>
          <TextBlock x:Name='VoicePreview' Grid.Row='2' Text='等待引擎输出…' Foreground='#CFD7EC' FontSize='11' VerticalAlignment='Center' TextTrimming='CharacterEllipsis'/>
        </Grid>
        <Border x:Name='VoiceDropLayer' Visibility='Collapsed' CornerRadius='15' Background='#228B5CF6' BorderBrush='#C9A7FF' BorderThickness='1.5' Padding='12,6'>
          <StackPanel Orientation='Horizontal' VerticalAlignment='Center' HorizontalAlignment='Center'>
            <Border Width='34' Height='34' CornerRadius='10' Background='#44C9A7FF' Margin='0,0,12,0'>
              <Path Data='M12,16 V4 M7,9 L12,4 L17,9 M4,17 V19 A2,2 0 0 0 6,21 H18 A2,2 0 0 0 20,19 V17' Stroke='#FFFFFF' StrokeThickness='2' Fill='Transparent' Width='18' Height='18' Stretch='Uniform'/>
            </Border>
            <StackPanel VerticalAlignment='Center'>
              <TextBlock x:Name='DropTitle' Text='松手即经 Subtitle Edit 自动转写' Foreground='#FFFFFF' FontSize='13.5' FontWeight='SemiBold'/>
              <TextBlock x:Name='DropSub' Text='自动归档至 D:\StarryRecordings 并更新目录.md' Foreground='#D6C4FF' FontSize='11' Margin='0,2,0,0'/>
            </StackPanel>
          </StackPanel>
        </Border>
      </Grid>
    </Border>
  </Grid>
</Window>";

        public IslandHud(string root, double fallbackScale, bool enabled,
            Action<string, string, string, string> onControl, Action onOpenPanel, Action onDisable,
            Action<string[]> onImportVoiceFiles, Action onPickVoiceFiles, Action<string> onOpenVoicePage, Action<string> log)
        {
            _root = root;
            _fallbackScale = fallbackScale;
            Enabled = enabled;
            _onControl = onControl;
            _onOpenPanel = onOpenPanel;
            _onDisable = onDisable;
            _onImportVoiceFiles = onImportVoiceFiles;
            _onPickVoiceFiles = onPickVoiceFiles;
            _onOpenVoicePage = onOpenVoicePage;
            _log = log;
            Init();
        }

        private System.Windows.Media.Brush Brush(string hex)
        {
            return (System.Windows.Media.Brush)_bc.ConvertFromString(hex);
        }

        private BitmapImage LoadIcon(string pkg)
        {
            string key = string.IsNullOrEmpty(pkg) ? "_starry" : pkg;
            BitmapImage cached;
            if (_imgCache.TryGetValue(key, out cached)) return cached;
            string file = string.IsNullOrEmpty(pkg)
                ? Path.Combine(_root, "ui", "icons", "starry_512.png")
                : Path.Combine(_root, "ui", "icons", "apps", pkg + ".png");
            if (!File.Exists(file)) return string.IsNullOrEmpty(pkg) ? null : LoadIcon("");
            try
            {
                BitmapImage bi = new BitmapImage();
                bi.BeginInit();
                bi.CacheOption = BitmapCacheOption.OnLoad;
                bi.UriSource = new Uri(file);
                bi.DecodePixelWidth = 64;
                bi.EndInit();
                bi.Freeze();
                _imgCache[key] = bi;
                return bi;
            }
            catch { return string.IsNullOrEmpty(pkg) ? null : LoadIcon(""); }
        }

        private void SetRoundedIcon(Border box, string pkg)
        {
            if (box == null) return;
            BitmapImage bi = LoadIcon(pkg);
            if (bi != null)
            {
                ImageBrush ib = new ImageBrush(bi);
                ib.Stretch = Stretch.UniformToFill;
                RenderOptions.SetBitmapScalingMode(ib, BitmapScalingMode.HighQuality);
                box.Background = ib;
            }
            else
            {
                box.Background = Brush("#18FFFFFF");
            }
        }

        private double GetDipScale()
        {
            try
            {
                PresentationSource src = PresentationSource.FromVisual(_win);
                if (src != null && src.CompositionTarget != null) return src.CompositionTarget.TransformToDevice.M11;
            }
            catch { }
            return _fallbackScale;
        }

        private void Place()
        {
            if (_win == null) return;
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            double dip = GetDipScale();
            double workLeft = wa.Left / dip;
            double workTop = wa.Top / dip;
            double workW = wa.Width / dip;
            _win.Left = Math.Round(workLeft + (workW - _win.Width) / 2.0);
            _win.Top = Math.Round(workTop);
        }

        private void SetExpanded(bool expand)
        {
            if (_win == null) return;
            _expanded = expand;
            if (expand)
            {
                _win.Width = 560.0;
                _win.Height = 118.0;
                _peekBox.Visibility = Visibility.Collapsed;
                _expBox.Visibility = Visibility.Visible;
                DoubleAnimation anim = new DoubleAnimation(0.76, 1.0, new Duration(TimeSpan.FromMilliseconds(160)));
                _expBox.BeginAnimation(UIElement.OpacityProperty, anim);
            }
            else
            {
                _expBox.Visibility = Visibility.Collapsed;
                _peekBox.Visibility = Visibility.Visible;
                bool showVoicePeek = _hasVoiceActive && _peekVoiceTxt != null && _peekVoiceTxt.Visibility == Visibility.Visible;
                _peekBox.Width = showVoicePeek ? 178.0 : 136.0;
                _win.Width = showVoicePeek ? 198.0 : 156.0;
                _win.Height = 24.0;
            }
            Place();
        }

        private void ScheduleCollapse(int ms)
        {
            if (_collapseTimer == null)
            {
                _collapseTimer = new System.Windows.Forms.Timer();
                _collapseTimer.Tick += delegate
                {
                    _collapseTimer.Stop();
                    if (!_hovering && !_hasClip && !_dragging) SetExpanded(false);
                };
            }
            _collapseTimer.Stop();
            _collapseTimer.Interval = ms;
            _collapseTimer.Start();
        }

        private static string[] FilterAudioDrop(System.Windows.IDataObject data)
        {
            if (data == null || !data.GetDataPresent(System.Windows.DataFormats.FileDrop)) return new string[0];
            string[] raw = data.GetData(System.Windows.DataFormats.FileDrop) as string[];
            if (raw == null || raw.Length == 0) return new string[0];
            List<string> ok = new List<string>();
            foreach (string f in raw)
            {
                if (string.IsNullOrEmpty(f)) continue;
                try
                {
                    if (File.Exists(f) && AudioExts.Contains(Path.GetExtension(f))) ok.Add(f);
                }
                catch { }
            }
            return ok.ToArray();
        }

        private void ShowDropLayer(string[] audioFiles)
        {
            _dragging = true;
            if (_collapseTimer != null) _collapseTimer.Stop();
            _mainLayer.Visibility = Visibility.Collapsed;
            _clipLayer.Visibility = Visibility.Collapsed;
            _voiceLayer.Visibility = Visibility.Collapsed;
            _voiceDropLayer.Visibility = Visibility.Visible;
            _expBox.BorderBrush = Brush("#C9A7FF");
            if (audioFiles.Length > 0)
            {
                _dropTitle.Text = audioFiles.Length == 1
                    ? ("松手即转写：" + Path.GetFileName(audioFiles[0]))
                    : ("松手即批量转写 " + audioFiles.Length + " 个录音文件");
                _dropSub.Text = "自动调用 Subtitle Edit CUDA 引擎并归档目录";
            }
            else
            {
                _dropTitle.Text = "请拖入音频或视频文件";
                _dropSub.Text = "支持 mp3 / m4a / wav / aac / ogg / flac / amr / mp4";
            }
            if (!_visible) { Place(); _win.Show(); _visible = true; }
            if (!_expanded) SetExpanded(true);
        }

        private void HideDropLayer()
        {
            if (!_dragging) return;
            _dragging = false;
            _voiceDropLayer.Visibility = Visibility.Collapsed;
            _expBox.BorderBrush = Brush("#30FFFFFF");
            if (_hasClip) _clipLayer.Visibility = Visibility.Visible;
            else if ((_hasVoiceActive && !_preferMediaWhileVoice) || _hasVoiceFreshDone) _voiceLayer.Visibility = Visibility.Visible;
            else _mainLayer.Visibility = Visibility.Visible;
            if (!_hovering && !_hasClip) ScheduleCollapse(700);
        }

        private void Init()
        {
            try
            {
                using (StringReader sr = new StringReader(IslandXaml))
                using (XmlReader xr = XmlReader.Create(sr))
                {
                    _win = (Window)XamlReader.Load(xr);
                }
                _peekBox = (Border)_win.FindName("PeekBox");
                _expBox = (Border)_win.FindName("ExpBox");
                _mainLayer = (FrameworkElement)_win.FindName("MainLayer");
                _clipLayer = (FrameworkElement)_win.FindName("ClipLayer");
                _voiceLayer = (FrameworkElement)_win.FindName("VoiceLayer");
                _voiceDropLayer = (FrameworkElement)_win.FindName("VoiceDropLayer");
                _peekDot = (System.Windows.Shapes.Ellipse)_win.FindName("PeekDot");
                _peekVoiceTxt = (TextBlock)_win.FindName("PeekVoiceTxt");
                _appIconBox = (Border)_win.FindName("AppIconBox");
                _clipIconBox = (Border)_win.FindName("ClipIconBox");
                _titleTxt = (TextBlock)_win.FindName("TitleTxt");
                _subTxt = (TextBlock)_win.FindName("SubTxt");
                _clipTitle = (TextBlock)_win.FindName("ClipTitle");
                _clipSub = (TextBlock)_win.FindName("ClipSub");
                _voiceTitle = (TextBlock)_win.FindName("VoiceTitle");
                _voiceMeta = (TextBlock)_win.FindName("VoiceMeta");
                _voicePreview = (TextBlock)_win.FindName("VoicePreview");
                _voiceProgTrack = (Border)_win.FindName("VoiceProgTrack");
                _voiceProgBar = (Border)_win.FindName("VoiceProgBar");
                _voiceRunBtns = (UIElement)_win.FindName("VoiceRunBtns");
                _voiceDoneBtns = (UIElement)_win.FindName("VoiceDoneBtns");
                _dropTitle = (TextBlock)_win.FindName("DropTitle");
                _dropSub = (TextBlock)_win.FindName("DropSub");
                _mediaBar = (UIElement)_win.FindName("MediaBar");
                _playIcon = (System.Windows.Shapes.Path)_win.FindName("PlayIcon");
                _btnClipGo = (System.Windows.Controls.Button)_win.FindName("BtnClipGo");

                _win.SourceInitialized += delegate(object sender, EventArgs e)
                {
                    IntPtr h = new WindowInteropHelper((Window)sender).Handle;
                    Native.MakeNoActivateTool(h);
                    Place();
                };

                _win.PreviewDragEnter += delegate(object s, System.Windows.DragEventArgs e)
                {
                    string[] files = FilterAudioDrop(e.Data);
                    ShowDropLayer(files);
                    e.Effects = files.Length > 0 ? System.Windows.DragDropEffects.Copy : System.Windows.DragDropEffects.None;
                    e.Handled = true;
                };
                _win.PreviewDragOver += delegate(object s, System.Windows.DragEventArgs e)
                {
                    string[] files = FilterAudioDrop(e.Data);
                    if (!_dragging) ShowDropLayer(files);
                    e.Effects = files.Length > 0 ? System.Windows.DragDropEffects.Copy : System.Windows.DragDropEffects.None;
                    e.Handled = true;
                };
                _win.PreviewDragLeave += delegate
                {
                    HideDropLayer();
                };
                _win.PreviewDrop += delegate(object s, System.Windows.DragEventArgs e)
                {
                    string[] files = FilterAudioDrop(e.Data);
                    HideDropLayer();
                    if (files.Length > 0 && _onImportVoiceFiles != null)
                    {
                        _preferMediaWhileVoice = false;
                        _onImportVoiceFiles(files);
                    }
                    e.Handled = true;
                };

                SetRoundedIcon(_appIconBox, "");
                SetRoundedIcon((Border)_win.FindName("ImgWx"), "com.tencent.mm");
                SetRoundedIcon((Border)_win.FindName("ImgXhs"), "com.xingin.xhs");
                SetRoundedIcon((Border)_win.FindName("ImgBili"), "tv.danmaku.bili");
                SetRoundedIcon((Border)_win.FindName("ImgDy"), "com.ss.android.ugc.aweme");
                SetRoundedIcon((Border)_win.FindName("ImgZh"), "com.zhihu.android");

                _win.MouseEnter += delegate
                {
                    _hovering = true;
                    if (_collapseTimer != null) _collapseTimer.Stop();
                    if (!_expanded) SetExpanded(true);
                };
                _win.MouseLeave += delegate
                {
                    _hovering = false;
                    if (!_hasClip) ScheduleCollapse(750);
                };
                _peekBox.MouseLeftButtonUp += delegate { SetExpanded(true); };

                Bind("BtnPrev", delegate { Fire("prev", "", "", ""); });
                Bind("BtnPlay", delegate { Fire("play_pause", "", "", ""); });
                Bind("BtnNext", delegate { Fire("next", "", "", ""); });
                Bind("BtnVolDown", delegate { Fire("vol_down", "", "", ""); });
                Bind("BtnVolUp", delegate { Fire("vol_up", "", "", ""); });
                Bind("BtnToPhone", delegate { Fire("handoff_to_phone", "", "", ""); });
                Bind("BtnToPc", delegate { Fire("handoff_to_pc", "", "", ""); });
                Bind("BtnMirrorCur", delegate { Fire("mirror_app", "", "", ""); });
                Bind("BtnVoice", delegate
                {
                    if (_hasVoiceActive) { _preferMediaWhileVoice = false; _mainLayer.Visibility = Visibility.Collapsed; _voiceLayer.Visibility = Visibility.Visible; }
                    else if (_onPickVoiceFiles != null) _onPickVoiceFiles();
                });
                Bind("BtnVoiceOpen", delegate { if (_onOpenVoicePage != null) _onOpenVoicePage(""); });
                Bind("BtnVoiceCancel", delegate { if (!string.IsNullOrEmpty(_voiceActiveId)) _onControl("voice_cancel", "", _voiceActiveId, ""); });
                Bind("BtnVoiceToMain", delegate
                {
                    _preferMediaWhileVoice = true;
                    _voiceLayer.Visibility = Visibility.Collapsed;
                    _mainLayer.Visibility = Visibility.Visible;
                });
                Bind("BtnVoiceCopy", delegate
                {
                    if (!string.IsNullOrEmpty(_voiceDoneText))
                    {
                        try { System.Windows.Forms.Clipboard.SetText(_voiceDoneText); ShowFeedback("已复制转写全文到剪贴板", false); }
                        catch (Exception ex) { ShowFeedback("复制失败：" + ex.Message, true); }
                    }
                    else ShowFeedback("暂无可复制文字", true);
                });
                Bind("BtnVoiceDir", delegate { if (!string.IsNullOrEmpty(_voiceDoneId)) _onControl("voice_open_dir", "", _voiceDoneId, ""); });
                Bind("BtnVoiceView", delegate { if (_onOpenVoicePage != null) _onOpenVoicePage(_voiceDoneId); });
                Bind("BtnVoiceDismiss", delegate
                {
                    _hasVoiceFreshDone = false;
                    string id = _voiceDoneId;
                    if (!string.IsNullOrEmpty(id)) _onControl("voice_dismiss", "", id, "");
                    _voiceLayer.Visibility = Visibility.Collapsed;
                    _mainLayer.Visibility = Visibility.Visible;
                    if (!_hovering) ScheduleCollapse(400);
                });
                Bind("BtnAppWx", delegate { Fire("mirror_app", "com.tencent.mm", "微信", ""); });
                Bind("BtnAppXhs", delegate { Fire("mirror_app", "com.xingin.xhs", "小红书", ""); });
                Bind("BtnAppBili", delegate { Fire("mirror_app", "tv.danmaku.bili", "B站", ""); });
                Bind("BtnAppDy", delegate { Fire("mirror_app", "com.ss.android.ugc.aweme", "抖音", ""); });
                Bind("BtnAppZh", delegate { Fire("mirror_app", "com.zhihu.android", "知乎", ""); });
                Bind("BtnClipGo", delegate { Fire("open_clip_link", string.IsNullOrEmpty(_clipPkg) ? "tv.danmaku.bili" : _clipPkg, "", _clipUrl); });
                Bind("BtnClipDismiss", delegate { Fire("dismiss_clip_link", "", "", ""); });

                System.Windows.Controls.ContextMenu cm = new System.Windows.Controls.ContextMenu();
                System.Windows.Controls.MenuItem m1 = new System.Windows.Controls.MenuItem { Header = "打开群星小窗面板" };
                m1.Click += delegate { _onOpenPanel(); };
                System.Windows.Controls.MenuItem m2 = new System.Windows.Controls.MenuItem { Header = "关闭顶栏灵动岛" };
                m2.Click += delegate { _onDisable(); };
                cm.Items.Add(m1);
                cm.Items.Add(m2);
                ((FrameworkElement)_win.FindName("RootGrid")).ContextMenu = cm;

                _log("Windows 原生顶栏灵动岛小窗已初始化");
            }
            catch (Exception ex)
            {
                _log("初始化灵动岛小窗失败：" + ex.Message);
            }
        }

        private void Bind(string name, RoutedEventHandler handler)
        {
            System.Windows.Controls.Button b = _win.FindName(name) as System.Windows.Controls.Button;
            if (b != null) b.Click += handler;
        }

        private void Fire(string cmd, string pkg, string name, string url)
        {
            string usePkg = !string.IsNullOrEmpty(pkg)
                ? pkg
                : (cmd == "mirror_app" ? "" : (!string.IsNullOrEmpty(_curPkg) ? _curPkg : _curFgPkg));
            _onControl(cmd, usePkg, name, url);
        }

        public string CurrentDevice { get { return _curDevice; } }

        public void ShowFeedback(string msg, bool isError)
        {
            if (_win == null || !Enabled) return;
            _feedbackUntil = DateTime.Now.AddSeconds(2.8);
            System.Windows.Media.Brush col = Brush(isError ? "#FF8585" : "#73F0B8");
            _subTxt.Foreground = col;
            _subTxt.Text = msg;
            if (_voicePreview != null && _voiceLayer != null && _voiceLayer.Visibility == Visibility.Visible)
            {
                _voicePreview.Foreground = col;
                _voicePreview.Text = msg;
            }
            if (!_visible) { Place(); _win.Show(); _visible = true; }
            SetExpanded(true);
            if (!_hovering) ScheduleCollapse(2600);
            if (_feedbackTimer == null)
            {
                _feedbackTimer = new System.Windows.Forms.Timer();
                _feedbackTimer.Interval = 2900;
                _feedbackTimer.Tick += delegate
                {
                    _feedbackTimer.Stop();
                    if (DateTime.Now >= _feedbackUntil)
                    {
                        _subTxt.Foreground = Brush("#AEB7CE");
                        _subTxt.Text = _normalSub;
                        if (_voicePreview != null) _voicePreview.Foreground = Brush("#CFD7EC");
                    }
                };
            }
            _feedbackTimer.Stop();
            _feedbackTimer.Start();
        }

        public void Update(Dictionary<string, object> snap, bool hubOnline)
        {
            if (_win == null) return;
            if (!Enabled)
            {
                if (_collapseTimer != null) _collapseTimer.Stop();
                _lastTitle = "";
                _hasClip = false;
                if (_visible) { _win.Hide(); _visible = false; }
                return;
            }

            Dictionary<string, object> active = JsonUtil.Dict(snap, "active");
            Dictionary<string, object> pdev = JsonUtil.Dict(snap, "primaryDevice");
            Dictionary<string, object> clip = JsonUtil.Dict(snap, "clipLink");
            Dictionary<string, object> voice = JsonUtil.Dict(snap, "voice");
            Dictionary<string, object> vActive = JsonUtil.Dict(voice, "active");
            Dictionary<string, object> vDone = JsonUtil.Dict(voice, "recentDone");
            string clipUrl = JsonUtil.Str(clip, "url", "");
            bool hasClip = !string.IsNullOrEmpty(clipUrl);

            _hasVoiceActive = vActive != null;
            _voiceActiveId = _hasVoiceActive ? JsonUtil.Str(vActive, "id", "") : "";
            if (!_hasVoiceActive) _preferMediaWhileVoice = false;

            _hasVoiceFreshDone = vDone != null && JsonUtil.Bool(vDone, "isFresh", false);
            _voiceDoneId = vDone != null ? JsonUtil.Str(vDone, "id", "") : "";
            _voiceDoneText = vDone != null ? JsonUtil.Str(vDone, "text", "") : "";

            // 更新收起态顶部呼吸点与实时百分比微字
            if (_hasVoiceActive)
            {
                int vPct = JsonUtil.Int(vActive, "progress", 0);
                string vSt = JsonUtil.Str(vActive, "status", "running");
                _peekVoiceTxt.Text = vSt == "queued" ? "排队中" : ("转写 " + vPct + "%");
                _peekVoiceTxt.Visibility = Visibility.Visible;
                _peekDot.Fill = Brush("#FFD98A");
                if (!_expanded && _visible)
                {
                    _peekBox.Width = 178.0;
                    _win.Width = 198.0;
                    Place();
                }
            }
            else
            {
                _peekVoiceTxt.Visibility = Visibility.Collapsed;
                if (!_expanded && _visible && _peekBox.Width > 140.0)
                {
                    _peekBox.Width = 136.0;
                    _win.Width = 156.0;
                    Place();
                }
            }

            if (_dragging) return;

            Border expBorder = _expBox;
            if (hasClip)
            {
                _hasClip = true;
                _clipUrl = clipUrl;
                _clipPkg = JsonUtil.Str(clip, "pkg", "tv.danmaku.bili");
                string ck = JsonUtil.Str(clip, "id", "") + "|" + clipUrl;
                bool isNewClip = ck != _lastClipKey;
                _lastClipKey = ck;
                SetRoundedIcon(_clipIconBox, _clipPkg);
                _clipTitle.Text = JsonUtil.Str(clip, "title", "检测到 B站链接");
                _clipSub.Text = JsonUtil.Str(clip, "sub", "点击直接跳转哔哩哔哩");
                _btnClipGo.Content = JsonUtil.Str(clip, "cta", "打开 B站");
                _mainLayer.Visibility = Visibility.Collapsed;
                _voiceLayer.Visibility = Visibility.Collapsed;
                _voiceDropLayer.Visibility = Visibility.Collapsed;
                _clipLayer.Visibility = Visibility.Visible;
                expBorder.BorderBrush = Brush("#88FB7299");
                _peekDot.Fill = Brush("#FFD98A");
                if (!_visible) { Place(); _win.Show(); _visible = true; }
                if (isNewClip) SetExpanded(true);
                return;
            }

            _hasClip = false;
            _lastClipKey = "";
            _clipLayer.Visibility = Visibility.Collapsed;
            _voiceDropLayer.Visibility = Visibility.Collapsed;

            // 语音转写进行中 / 刚完成卡片层（不依赖手机 ADB，单电脑即生效）
            if (_hasVoiceActive && !_preferMediaWhileVoice)
            {
                string vt = JsonUtil.Str(vActive, "title", "录音文件");
                string vc = JsonUtil.Str(vActive, "category", "收件箱");
                int vp = JsonUtil.Int(vActive, "progress", 0);
                int qCnt = JsonUtil.Int(voice, "queueCount", 1);
                string vst = JsonUtil.Str(vActive, "status", "running");
                string live = JsonUtil.Str(vActive, "livePreview", "");
                string smsg = JsonUtil.Str(vActive, "statusMsg", "Subtitle Edit 引擎转写中…");

                _voiceTitle.Text = (vst == "queued" ? "排队转写 · " : "正在转写 · ") + vt;
                _voiceMeta.Foreground = Brush("#FFD98A");
                _voiceMeta.Text = vc + " · " + (vst == "queued" ? "等待队列" : (vp + "%")) + (qCnt > 1 ? (" · 队列 " + qCnt) : "");
                _voicePreview.Text = string.IsNullOrEmpty(live) ? smsg : ("实时：" + live);
                _voiceProgTrack.Visibility = Visibility.Visible;
                _voiceProgBar.Width = Math.Max(10.0, 504.0 * Math.Min(100, Math.Max(2, vp)) / 100.0);
                _voiceRunBtns.Visibility = Visibility.Visible;
                _voiceDoneBtns.Visibility = Visibility.Collapsed;
                _mainLayer.Visibility = Visibility.Collapsed;
                _voiceLayer.Visibility = Visibility.Visible;
                expBorder.BorderBrush = Brush("#77C9A7FF");
                if (!_visible) { Place(); SetExpanded(false); _win.Show(); _visible = true; }
                return;
            }
            if (_hasVoiceFreshDone)
            {
                string vt = JsonUtil.Str(vDone, "title", "录音文件");
                string vc = JsonUtil.Str(vDone, "category", "收件箱");
                string dur = JsonUtil.Str(vDone, "durationText", "");
                int segs = JsonUtil.Int(vDone, "segCount", 0);
                string prev = JsonUtil.Str(vDone, "preview", "转写已完成，已写入目录.md");
                _voiceTitle.Text = "转写完成 · " + vt;
                _voiceMeta.Foreground = Brush("#7EE8B0");
                _voiceMeta.Text = vc + (string.IsNullOrEmpty(dur) ? "" : (" · " + dur)) + (segs > 0 ? (" · " + segs + " 句") : "") + " · 已归档目录";
                _voicePreview.Text = prev;
                _voiceProgTrack.Visibility = Visibility.Collapsed;
                _voiceRunBtns.Visibility = Visibility.Collapsed;
                _voiceDoneBtns.Visibility = Visibility.Visible;
                _mainLayer.Visibility = Visibility.Collapsed;
                _voiceLayer.Visibility = Visibility.Visible;
                expBorder.BorderBrush = Brush("#887EE8B0");
                _peekDot.Fill = Brush("#7EE8B0");
                bool isNewDone = !string.IsNullOrEmpty(_voiceDoneId) && _voiceDoneId != _lastPoppedDoneId;
                if (isNewDone) _lastPoppedDoneId = _voiceDoneId;
                if (!_visible) { Place(); _win.Show(); _visible = true; }
                if (isNewDone)
                {
                    SetExpanded(true);
                    if (!_hovering) ScheduleCollapse(9000);
                }
                return;
            }

            _voiceLayer.Visibility = Visibility.Collapsed;
            _mainLayer.Visibility = Visibility.Visible;
            expBorder.BorderBrush = Brush("#30FFFFFF");

            string activeTitle = JsonUtil.Str(active, "title", "");
            if (active == null && pdev == null)
            {
                _curDevice = ""; _curPkg = ""; _curFgPkg = "";
                SetRoundedIcon(_appIconBox, "");
                _titleTxt.Text = "群星灵动岛 · 待机就绪";
                _normalSub = "等待手机连入 · 悬停可接力网页或开启单窗";
                _playIcon.Data = Geometry.Parse("M8,5 V19 L19,12 Z");
                _mediaBar.Opacity = 0.35;
                _peekDot.Fill = Brush("#C9A7FF");
                if (DateTime.Now >= _feedbackUntil) { _subTxt.Foreground = Brush("#AEB7CE"); _subTxt.Text = _normalSub; }
                if (!_visible && hubOnline) { Place(); SetExpanded(false); _win.Show(); _visible = true; }
                return;
            }

            _curFgPkg = JsonUtil.Str(pdev, "fgPkg", "");
            if (active != null && !string.IsNullOrEmpty(activeTitle))
            {
                _curDevice = JsonUtil.Str(active, "device", JsonUtil.Str(pdev, "id", ""));
                _curPkg = JsonUtil.Str(active, "pkg", _curFgPkg);
                string appName = JsonUtil.Str(active, "appName", "媒体");
                string devName = JsonUtil.Str(active, "deviceName", _curDevice);
                string artist = JsonUtil.Str(active, "artist", "");
                string pos = JsonUtil.Str(active, "positionText", "");
                bool playing = JsonUtil.Bool(active, "playing", false);

                SetRoundedIcon(_appIconBox, _curPkg);
                _titleTxt.Text = activeTitle;
                List<string> parts = new List<string>();
                if (!string.IsNullOrEmpty(appName)) parts.Add(appName);
                if (!string.IsNullOrEmpty(pos)) parts.Add(pos);
                if (!string.IsNullOrEmpty(artist)) parts.Add(artist);
                if (!string.IsNullOrEmpty(devName)) parts.Add(devName);
                _normalSub = string.Join(" · ", parts.ToArray());
                _playIcon.Data = Geometry.Parse(playing ? "M6,5 H10 V19 H6 Z M14,5 H18 V19 H14 Z" : "M8,5 V19 L19,12 Z");
                _mediaBar.Opacity = 1.0;
                _peekDot.Fill = Brush(playing ? "#FB7299" : "#949EB8");

                bool isNewTrack = activeTitle != _lastTitle;
                _lastTitle = activeTitle;
                if (DateTime.Now >= _feedbackUntil) { _subTxt.Foreground = Brush("#AEB7CE"); _subTxt.Text = _normalSub; }
                if (!_visible)
                {
                    Place();
                    SetExpanded(true);
                    _win.Show();
                    _visible = true;
                    if (!_hovering) ScheduleCollapse(2500);
                }
                else if (isNewTrack && !_hovering)
                {
                    SetExpanded(true);
                    ScheduleCollapse(2500);
                }
            }
            else if (pdev != null)
            {
                _curDevice = JsonUtil.Str(pdev, "id", "");
                _curPkg = _curFgPkg;
                string devName = JsonUtil.Str(pdev, "name", _curDevice);
                string fgName = JsonUtil.Str(pdev, "fgAppName", "");
                SetRoundedIcon(_appIconBox, _curFgPkg);
                _titleTxt.Text = devName + " · 跨端接力";
                _normalSub = string.IsNullOrEmpty(fgName) ? "悬停即可接力网页/视频或单窗投屏" : ("当前前台：" + fgName + " · 接力 / 单窗就绪");
                _playIcon.Data = Geometry.Parse("M8,5 V19 L19,12 Z");
                _mediaBar.Opacity = 0.45;
                _peekDot.Fill = Brush("#8FD3FF");
                if (DateTime.Now >= _feedbackUntil) { _subTxt.Foreground = Brush("#AEB7CE"); _subTxt.Text = _normalSub; }
                if (!_visible) { Place(); SetExpanded(false); _win.Show(); _visible = true; }
            }
        }

        public void Close()
        {
            if (_collapseTimer != null) _collapseTimer.Stop();
            if (_feedbackTimer != null) _feedbackTimer.Stop();
            if (_win != null) { try { _win.Close(); } catch { } _win = null; }
        }
    }

    internal sealed class ToastHost
    {
        private readonly double _fallbackScale;
        private readonly Action<Dictionary<string, object>> _onAction;
        private readonly Action<string> _onOpenUrl;
        private readonly Action<string, string> _fallbackBalloon;
        private readonly Action<string> _log;
        private readonly BrushConverter _bc = new BrushConverter();
        private Window _win;
        private System.Windows.Forms.Timer _timer;

        private const string ToastXaml =
@"<Window xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation'
        xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
        WindowStyle='None' AllowsTransparency='True' Background='Transparent'
        Topmost='True' ShowInTaskbar='False' ShowActivated='False' ResizeMode='NoResize'
        SizeToContent='Height' Width='376' UseLayoutRounding='True' SnapsToDevicePixels='True'
        FontFamily='Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI'>
  <Window.Resources>
    <Style x:Key='ToastCloseBtn' TargetType='Button'>
      <Setter Property='Width' Value='22'/>
      <Setter Property='Height' Value='22'/>
      <Setter Property='Cursor' Value='Hand'/>
      <Setter Property='Focusable' Value='False'/>
      <Setter Property='Foreground' Value='#9EA7C0'/>
      <Setter Property='Background' Value='Transparent'/>
      <Setter Property='FontSize' Value='14'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='11' Background='{TemplateBinding Background}'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center' Margin='0,-1,0,0'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='Background' Value='#24FFFFFF'/><Setter Property='Foreground' Value='#FFFFFF'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.75'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key='ToastPillBtn' TargetType='Button'>
      <Setter Property='Height' Value='26'/>
      <Setter Property='Padding' Value='13,0'/>
      <Setter Property='Margin' Value='6,0,0,0'/>
      <Setter Property='Cursor' Value='Hand'/>
      <Setter Property='Focusable' Value='False'/>
      <Setter Property='FontSize' Value='11.5'/>
      <Setter Property='Template'>
        <Setter.Value>
          <ControlTemplate TargetType='Button'>
            <Border x:Name='bd' CornerRadius='13' Background='{TemplateBinding Background}' BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='{TemplateBinding BorderThickness}' Padding='{TemplateBinding Padding}'>
              <ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.88'/></Trigger>
              <Trigger Property='IsPressed' Value='True'><Setter TargetName='bd' Property='Opacity' Value='0.72'/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Border Margin='8' CornerRadius='16' Background='#F2101424' BorderBrush='#38C9A7FF' BorderThickness='1'>
    <Border.Effect><DropShadowEffect BlurRadius='18' ShadowDepth='5' Opacity='0.55' Color='#000000'/></Border.Effect>
    <StackPanel Margin='14,11,12,12'>
      <Grid>
        <Grid.ColumnDefinitions><ColumnDefinition Width='*'/><ColumnDefinition Width='Auto'/></Grid.ColumnDefinitions>
        <TextBlock x:Name='ToastTitle' Grid.Column='0' Text='群星' Foreground='#FFD98A' FontSize='12.5' FontWeight='SemiBold' TextTrimming='CharacterEllipsis' VerticalAlignment='Center'/>
        <Button x:Name='ToastClose' Grid.Column='1' Style='{StaticResource ToastCloseBtn}' Content='×'/>
      </Grid>
      <TextBlock x:Name='ToastBody' Text='' Foreground='#E8ECF7' FontSize='12' TextWrapping='Wrap' MaxHeight='68' Margin='0,5,0,0' LineHeight='18'/>
      <StackPanel x:Name='ToastActions' Orientation='Horizontal' HorizontalAlignment='Right' Margin='0,10,0,0'/>
    </StackPanel>
  </Border>
</Window>";

        private static readonly Dictionary<string, string> Labels = new Dictionary<string, string>
        {
            { "accept", "接受" }, { "reject", "拒绝" }, { "pair", "配对" }, { "once", "接收" }, { "no", "拒收" }
        };

        public ToastHost(double fallbackScale, Action<Dictionary<string, object>> onAction, Action<string> onOpenUrl, Action<string, string> fallbackBalloon, Action<string> log)
        {
            _fallbackScale = fallbackScale;
            _onAction = onAction;
            _onOpenUrl = onOpenUrl;
            _fallbackBalloon = fallbackBalloon;
            _log = log;
        }

        private System.Windows.Media.Brush Brush(string hex) { return (System.Windows.Media.Brush)_bc.ConvertFromString(hex); }

        public void Close()
        {
            if (_timer != null) _timer.Stop();
            if (_win != null) { try { _win.Close(); } catch { } _win = null; }
        }

        public void Show(Dictionary<string, object> item)
        {
            if (item == null) return;
            string title = JsonUtil.Str(item, "title", "群星");
            string body = JsonUtil.Str(item, "body", "");
            string url = JsonUtil.Str(item, "url", "");
            Dictionary<string, object> actions = JsonUtil.Dict(item, "actions");
            bool hasActions = actions != null && actions.Count > 0;

            try
            {
                Close();
                Window tw;
                using (StringReader sr = new StringReader(ToastXaml))
                using (XmlReader xr = XmlReader.Create(sr))
                {
                    tw = (Window)XamlReader.Load(xr);
                }
                tw.SourceInitialized += delegate(object sender, EventArgs e)
                {
                    Native.MakeNoActivateTool(new WindowInteropHelper((Window)sender).Handle);
                };
                ((TextBlock)tw.FindName("ToastTitle")).Text = title;
                ((TextBlock)tw.FindName("ToastBody")).Text = body;
                ((System.Windows.Controls.Button)tw.FindName("ToastClose")).Click += delegate { Close(); };
                StackPanel actPanel = (StackPanel)tw.FindName("ToastActions");

                Style pillStyle = tw.TryFindResource("ToastPillBtn") as Style;
                if (hasActions)
                {
                    foreach (KeyValuePair<string, object> kv in actions)
                    {
                        Dictionary<string, object> spec = kv.Value as Dictionary<string, object>;
                        if (spec == null) continue;
                        string lbl;
                        if (!Labels.TryGetValue(kv.Key, out lbl)) lbl = kv.Key;
                        bool isPri = kv.Key == "accept" || kv.Key == "pair" || kv.Key == "once";
                        System.Windows.Controls.Button btn = MakeButton(lbl, isPri, pillStyle);
                        btn.Click += delegate { Close(); _onAction(spec); };
                        actPanel.Children.Add(btn);
                    }
                }
                if (!string.IsNullOrEmpty(url))
                {
                    System.Windows.Controls.Button btnV = MakeButton("查看", false, pillStyle);
                    btnV.Click += delegate { Close(); _onOpenUrl(url); };
                    actPanel.Children.Add(btnV);
                }
                if (actPanel.Children.Count == 0) actPanel.Visibility = Visibility.Collapsed;

                tw.Left = -10000;
                tw.Top = -10000;
                tw.Opacity = 0;
                tw.Show();
                tw.UpdateLayout();
                Rectangle wa = Screen.PrimaryScreen.WorkingArea;
                double dip = _fallbackScale;
                try
                {
                    PresentationSource src = PresentationSource.FromVisual(tw);
                    if (src != null && src.CompositionTarget != null) dip = src.CompositionTarget.TransformToDevice.M11;
                }
                catch { }
                tw.Left = Math.Round((wa.Right / dip) - tw.ActualWidth - 8);
                tw.Top = Math.Round((wa.Bottom / dip) - tw.ActualHeight - 8);
                tw.BeginAnimation(UIElement.OpacityProperty, new DoubleAnimation(0.0, 1.0, new Duration(TimeSpan.FromMilliseconds(140))));
                _win = tw;

                if (_timer == null)
                {
                    _timer = new System.Windows.Forms.Timer();
                    _timer.Tick += delegate { Close(); };
                }
                _timer.Stop();
                _timer.Interval = hasActions ? 16000 : 5200;
                _timer.Start();
            }
            catch (Exception ex)
            {
                _log("通知浮窗出错：" + ex.Message);
                _fallbackBalloon(title, body);
            }
        }

        private System.Windows.Controls.Button MakeButton(string text, bool isPri, Style pillStyle)
        {
            System.Windows.Controls.Button b = new System.Windows.Controls.Button();
            if (pillStyle != null) b.Style = pillStyle;
            b.Content = text;
            b.FontWeight = isPri ? FontWeights.SemiBold : FontWeights.Normal;
            b.Foreground = Brush(isPri ? "#0B0D17" : "#E8ECF7");
            b.Background = Brush(isPri ? "#C9A7FF" : "#1EFFFFFF");
            b.BorderBrush = Brush(isPri ? "#00FFFFFF" : "#2EFFFFFF");
            b.BorderThickness = new Thickness(1);
            return b;
        }
    }

    internal sealed class StarryApp
    {
        private readonly string _root;
        private readonly string _dataDir;
        private readonly string _logFile;
        private readonly string _panelCmd;
        private readonly string _appCmd;
        private readonly string _toastCmd;
        private readonly string _toastLog;
        private readonly string _setFile;
        private readonly string _pidFile;
        private readonly int _port;
        private readonly string _baseUrl;
        private readonly double _scale;

        private readonly AsyncHttp _http = new AsyncHttp();
        private readonly HubManager _hub;
        private readonly NotifyIcon _tray;
        private readonly Icon _iconOk;
        private readonly Icon _iconOff;
        private readonly GlassForm _form;
        private readonly WebViewHost _wv;
        private readonly IslandHud _island;
        private readonly ToastHost _toast;
        private readonly System.Windows.Forms.Timer _timer;

        private DateTime _hiddenAt = DateTime.MinValue;
        private DateTime _lastWebdavPull = DateTime.MinValue;
        private bool _hidePinned;
        private DateTime _pinHideUntil = DateTime.MinValue;
        private long _setStamp = -1;
        private int _tick;
        private bool _restarting;

        public StarryApp(string root)
        {
            _root = root;
            _dataDir = Path.Combine(root, "data");
            Directory.CreateDirectory(_dataDir);
            _logFile = Path.Combine(_dataDir, "app.log");
            _panelCmd = Path.Combine(_dataDir, "panel.cmd");
            _appCmd = Path.Combine(_dataDir, "app.cmd");
            _toastCmd = Path.Combine(_dataDir, "toast.cmd");
            _toastLog = Path.Combine(_dataDir, "toast.jsonl");
            _setFile = Path.Combine(_dataDir, "settings.json");
            _pidFile = Path.Combine(_dataDir, "tray.pid");

            try { File.WriteAllText(_pidFile, Process.GetCurrentProcess().Id.ToString()); } catch { }
            Log("---- 群星 Windows 原生壳启动 ----");

            uint dpi = 96;
            try { dpi = Native.GetDpiForSystem(); } catch { }
            _scale = Math.Max(1.0, dpi / 96.0);

            _port = ReadPort();
            _baseUrl = "http://127.0.0.1:" + _port;
            _hub = new HubManager(_root, _port, _baseUrl, Log);

            _iconOk = LoadTrayIcon("starry", System.Drawing.Color.FromArgb(255, 217, 138));
            _iconOff = LoadTrayIcon("starry_off", System.Drawing.Color.FromArgb(130, 138, 160));

            _tray = new NotifyIcon();
            _tray.Icon = _iconOff;
            _tray.Text = "群星 · 启动中";
            _tray.Visible = true;

            _form = new GlassForm();
            _form.FormBorderStyle = FormBorderStyle.Sizable;
            _form.ControlBox = false;
            _form.Text = "群星";
            try { _form.Icon = new Icon(Path.Combine(_root, "ui", "icons", "starry.ico"), 32, 32); } catch { }
            _form.ShowInTaskbar = false;
            _form.StartPosition = FormStartPosition.Manual;
            _form.BackColor = System.Drawing.Color.Black;
            _form.AutoScaleMode = AutoScaleMode.None;
            _form.Shown += delegate { ApplyBackdrop(); };
            _form.Deactivate += delegate
            {
                if (_hidePinned && DateTime.Now < _pinHideUntil) return;
                if (JsonUtil.Bool(GetSettings(), "autoHide", true)) HidePanel();
                else PullWebdavInBackground("deactivate");
            };
            _form.FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; HidePanel(); }
            };

            _wv = new WebViewHost(_form, _root, _dataDir, _baseUrl, Log, OnWebMessage);
            _island = new IslandHud(_root, _scale, JsonUtil.Bool(GetSettings(), "island", true),
                ControlIsland,
                delegate { if (_wv.Fallback) OpenInBrowser(); else ShowPanel(""); },
                delegate { _island.Enabled = false; _island.Update(null, false); SaveSettingPatch("island", false); },
                ImportVoiceFiles,
                PickVoiceFilesFromIsland,
                delegate(string id) { if (_wv.Fallback) OpenExternal(_baseUrl + "/voice"); else ShowPanel(_baseUrl + "/voice"); },
                Log);
            _toast = new ToastHost(_scale,
                delegate(Dictionary<string, object> spec) { RunRawAction(spec); },
                delegate(string u)
                {
                    if (Regex.IsMatch(u, @"^https?://(127\.0\.0\.1|localhost)", RegexOptions.IgnoreCase) && !_wv.Fallback) ShowPanel(u);
                    else OpenExternal(u);
                },
                delegate(string t, string b) { _tray.ShowBalloonTip(3000, t, b, ToolTipIcon.Info); },
                Log);

            BuildTrayMenu();

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 350;
            _timer.Tick += OnTick;
        }

        public bool Run()
        {
            _hub.Start();
            _timer.Start();
            if (!_wv.Fallback) ShowPanel("");
            else { Thread.Sleep(1500); OpenInBrowser(); }
            _tray.ShowBalloonTip(2500, "群星", "已在右下角常驻，点星星打开小窗，顶栏已开启灵动岛", ToolTipIcon.Info);
            System.Windows.Forms.Application.Run();
            Cleanup();
            return _restarting;
        }

        private void Cleanup()
        {
            try { _timer.Stop(); } catch { }
            try { _toast.Close(); } catch { }
            try { _island.Close(); } catch { }
            if (!_restarting) _hub.Stop();
            try { if (File.Exists(_pidFile)) File.Delete(_pidFile); } catch { }
            try { _tray.Visible = false; _tray.Dispose(); } catch { }
            try { _form.Dispose(); } catch { }
        }

        private void Log(string msg)
        {
            try { File.AppendAllText(_logFile, DateTime.Now.ToString("MM-dd HH:mm:ss") + " " + msg + "\r\n", Encoding.UTF8); }
            catch { }
        }

        private int ReadPort()
        {
            try
            {
                string cfg = File.ReadAllText(Path.Combine(_root, "config.json"), Encoding.UTF8);
                Dictionary<string, object> d = JsonUtil.ParseDict(cfg);
                return JsonUtil.Int(JsonUtil.Dict(d, "http"), "port", 8787);
            }
            catch { return 8787; }
        }

        private Dictionary<string, object> GetSettings()
        {
            Dictionary<string, object> d = new Dictionary<string, object>
            {
                { "size", "normal" }, { "autoHide", true }, { "topmost", true }, { "bg", "acrylic" }, { "island", true }
            };
            try
            {
                if (File.Exists(_setFile))
                {
                    Dictionary<string, object> j = JsonUtil.ParseDict(File.ReadAllText(_setFile, Encoding.UTF8));
                    if (j != null) foreach (KeyValuePair<string, object> kv in j) d[kv.Key] = kv.Value;
                }
            }
            catch { }
            return d;
        }

        private void SaveSettingPatch(string key, object val)
        {
            Dictionary<string, object> patch = new Dictionary<string, object> { { key, val } };
            _http.Request(_baseUrl + "/api/settings", patch, null, 3000);
            try
            {
                Dictionary<string, object> cur = GetSettings();
                cur[key] = val;
                File.WriteAllText(_setFile, JsonUtil.Stringify(cur), new UTF8Encoding(false));
            }
            catch { }
        }

        private Icon LoadTrayIcon(string name, System.Drawing.Color fallbackColor)
        {
            string f = Path.Combine(_root, "ui", "icons", name + ".ico");
            if (File.Exists(f))
            {
                try { return new Icon(f, SystemInformation.SmallIconSize); } catch { }
            }
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                PointF[] pts = new PointF[10];
                for (int i = 0; i < 10; i++)
                {
                    double r = (i % 2 == 0) ? 14.5 : 6.2;
                    double a = -Math.PI / 2.0 + i * Math.PI / 5.0;
                    pts[i] = new PointF((float)(16 + r * Math.Cos(a)), (float)(17 + r * Math.Sin(a)));
                }
                using (SolidBrush br = new SolidBrush(fallbackColor)) g.FillPolygon(br, pts);
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        private void PlacePanel()
        {
            Dictionary<string, object> s = GetSettings();
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            string sz = JsonUtil.Str(s, "size", "normal");
            int w = 430, h = 760;
            if (sz == "mini") { w = 380; h = 640; }
            else if (sz == "large") { w = 560; h = 880; }
            int pw = (int)(w * _scale);
            int ph = (int)Math.Min(h * _scale, wa.Height - 24 * _scale);
            int m = (int)(12 * _scale);
            _form.SetBounds(wa.Right - pw - m, wa.Bottom - ph - m, pw, ph);
            _form.TopMost = JsonUtil.Bool(s, "topmost", true);
        }

        private void ApplyBackdrop()
        {
            if (!_form.IsHandleCreated) return;
            IntPtr h = _form.Handle;
            Dictionary<string, object> s = GetSettings();
            Native.Attr(h, 20, 1);
            Native.Attr(h, 33, 2);
            if (JsonUtil.Str(s, "bg", "acrylic") == "acrylic") { Native.Extend(h, -1); Native.Attr(h, 38, 3); }
            else { Native.Extend(h, 0); Native.Attr(h, 38, 1); }
        }

        private void ShowPanel(string notifyUrl)
        {
            PlacePanel();
            _form.Show();
            ApplyBackdrop();
            _form.Activate();
            Native.SetForegroundWindow(_form.Handle);
            _wv.NotifyShown(notifyUrl);
        }

        private void HidePanel()
        {
            bool wasVis = _form.Visible;
            _hiddenAt = DateTime.Now;
            _form.Hide();
            if (wasVis) PullWebdavInBackground("hide_panel");
        }

        private void TogglePanel()
        {
            if (_form.Visible) HidePanel();
            else if ((DateTime.Now - _hiddenAt).TotalMilliseconds > 350) ShowPanel("");
        }

        private void OnWebMessage(string m)
        {
            if (m == "hide") HidePanel();
            else if (m == "settings") _setStamp = -1;
            else if (m == "browser") OpenInBrowser();
            else if (m == "pin:on") { _hidePinned = true; _pinHideUntil = DateTime.Now.AddMinutes(3); }
            else if (m == "pin:off") { _hidePinned = false; }
            else if (m == "open:voice") { OpenExternal(_baseUrl + "/voice"); }
        }

        private void ImportVoiceFiles(string[] paths)
        {
            if (paths == null || paths.Length == 0) return;
            Dictionary<string, object> payload = new Dictionary<string, object>
            {
                { "paths", paths },
                { "source", "island" }
            };
            _island.ShowFeedback("正在导入 " + paths.Length + " 个录音到 Subtitle Edit 队列…", false);
            _http.Request(_baseUrl + "/api/voice/import-paths", payload, delegate(string res, string err)
            {
                if (!string.IsNullOrEmpty(err)) { _island.ShowFeedback("导入失败：" + err, true); return; }
                Dictionary<string, object> o = JsonUtil.ParseDict(res);
                if (o != null && JsonUtil.Bool(o, "ok", false))
                {
                    int cnt = JsonUtil.Int(o, "count", paths.Length);
                    _island.ShowFeedback("已导入 " + cnt + " 条录音，Subtitle Edit 引擎开始转写", false);
                    RefreshIsland();
                }
                else
                {
                    _island.ShowFeedback(JsonUtil.Str(o, "error", "导入失败"), true);
                }
            }, 15000);
        }

        private void PickVoiceFilesFromIsland()
        {
            try
            {
                using (System.Windows.Forms.OpenFileDialog dlg = new System.Windows.Forms.OpenFileDialog())
                {
                    dlg.Title = "选择要转写的录音文件（将自动调用 Subtitle Edit 并归档目录）";
                    dlg.Filter = "音频与视频|*.mp3;*.m4a;*.wav;*.aac;*.ogg;*.opus;*.flac;*.amr;*.3gp;*.wma;*.webm;*.mp4;*.mkv;*.mov|所有文件|*.*";
                    dlg.Multiselect = true;
                    if (dlg.ShowDialog() == System.Windows.Forms.DialogResult.OK && dlg.FileNames != null && dlg.FileNames.Length > 0)
                    {
                        ImportVoiceFiles(dlg.FileNames);
                    }
                }
            }
            catch (Exception ex)
            {
                _island.ShowFeedback("选择文件失败：" + ex.Message, true);
            }
        }

        private void CopyLatestVoiceTranscript()
        {
            _http.Request(_baseUrl + "/api/voice/hud", null, delegate(string res, string err)
            {
                if (!string.IsNullOrEmpty(err)) { _tray.ShowBalloonTip(3000, "群星录音", "读取失败：" + err, ToolTipIcon.Warning); return; }
                Dictionary<string, object> o = JsonUtil.ParseDict(res);
                Dictionary<string, object> done = JsonUtil.Dict(o, "recentDone");
                string txt = JsonUtil.Str(done, "text", "");
                string title = JsonUtil.Str(done, "title", "");
                if (string.IsNullOrEmpty(txt))
                {
                    _tray.ShowBalloonTip(2500, "群星录音", "暂无已完成的转写文字稿", ToolTipIcon.Info);
                    return;
                }
                try
                {
                    System.Windows.Forms.Clipboard.SetText(txt);
                    _tray.ShowBalloonTip(2500, "群星录音", "已复制《" + title + "》全文（" + txt.Length + " 字）", ToolTipIcon.Info);
                }
                catch (Exception ex)
                {
                    _tray.ShowBalloonTip(3000, "群星录音", "写入剪贴板失败：" + ex.Message, ToolTipIcon.Warning);
                }
            }, 5000);
        }

        public static void OpenExternal(string target)
        {
            if (string.IsNullOrWhiteSpace(target)) return;
            try
            {
                if (Regex.IsMatch(target, @"^https?://", RegexOptions.IgnoreCase))
                    Process.Start("rundll32.exe", "url.dll,FileProtocolHandler " + target);
                else
                    Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            }
            catch { }
        }

        private void OpenInBrowser()
        {
            string[] cands = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe")
            };
            foreach (string p in cands)
            {
                if (File.Exists(p))
                {
                    try { Process.Start(p, "--app=" + _baseUrl + "/ --window-size=460,820"); return; } catch { }
                }
            }
            OpenExternal(_baseUrl + "/");
        }

        private void PullWebdavInBackground(string reason)
        {
            if (!_hub.Online) return;
            if ((DateTime.Now - _lastWebdavPull).TotalSeconds < 15) return;
            _lastWebdavPull = DateTime.Now;
            Dictionary<string, object> b = new Dictionary<string, object> { { "trigger", "win_bg:" + reason } };
            _http.Request(_baseUrl + "/api/webdav/pull", b, null, 8000);
        }

        private void Act(string adapter, string action, string device, Dictionary<string, object> extra)
        {
            Dictionary<string, object> a = new Dictionary<string, object>();
            if (!string.IsNullOrEmpty(device)) a["device"] = device;
            if (extra != null) foreach (KeyValuePair<string, object> kv in extra) a[kv.Key] = kv.Value;
            Dictionary<string, object> body = new Dictionary<string, object>
            {
                { "adapter", adapter }, { "action", action }, { "args", a }
            };
            RunRawAction(body);
        }

        private void RunRawAction(Dictionary<string, object> body)
        {
            _http.Request(_baseUrl + "/api/action", body, delegate(string res, string err)
            {
                if (!string.IsNullOrEmpty(err))
                {
                    _tray.ShowBalloonTip(3000, "群星", "中台没有响应，正在重启…", ToolTipIcon.Warning);
                    _hub.Start();
                    return;
                }
                Dictionary<string, object> o = JsonUtil.ParseDict(res);
                if (o == null) return;
                if (JsonUtil.Bool(o, "ok", false))
                {
                    string r = JsonUtil.Str(o, "result", "");
                    if (!string.IsNullOrEmpty(r) && r.Length < 120) _tray.ShowBalloonTip(2500, "群星", r, ToolTipIcon.Info);
                }
                else
                {
                    _tray.ShowBalloonTip(4000, "群星", JsonUtil.Str(o, "error", "操作失败"), ToolTipIcon.Warning);
                }
            }, 8000);
        }

        private void ControlIsland(string cmd, string pkg, string name, string url)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>
            {
                { "device", _island.CurrentDevice }, { "cmd", cmd }, { "pkg", pkg ?? "" }
            };
            if (!string.IsNullOrEmpty(name))
            {
                payload["name"] = name;
                if (cmd != null && cmd.StartsWith("voice_")) payload["value"] = name;
            }
            if (!string.IsNullOrEmpty(url)) payload["url"] = url;
            Log("灵动岛指令：" + cmd + " dev=" + _island.CurrentDevice + " pkg=" + pkg);
            _http.Request(_baseUrl + "/api/island/control", payload, delegate(string res, string err)
            {
                if (!string.IsNullOrEmpty(err)) { _island.ShowFeedback(err, true); return; }
                Dictionary<string, object> o = JsonUtil.ParseDict(res);
                if (o == null) return;
                if (JsonUtil.Bool(o, "ok", false))
                {
                    _island.Update(o, _hub.Online);
                    string toast = JsonUtil.Str(o, "toast", "");
                    if (!string.IsNullOrEmpty(toast)) _island.ShowFeedback(toast, false);
                }
                else
                {
                    _island.ShowFeedback(JsonUtil.Str(o, "error", "操作失败"), true);
                }
            }, 10000);
        }

        private void RefreshIsland()
        {
            if (!_hub.Online || !_island.Enabled || _island.Polling) return;
            _island.Polling = true;
            _http.Request(_baseUrl + "/api/island", null, delegate(string res, string err)
            {
                _island.Polling = false;
                if (!string.IsNullOrEmpty(err) || string.IsNullOrEmpty(res)) return;
                Dictionary<string, object> o = JsonUtil.ParseDict(res);
                if (o != null && JsonUtil.Bool(o, "ok", false)) _island.Update(o, _hub.Online);
            }, 4000);
        }

        private void BuildTrayMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            Action<string, EventHandler> add = delegate(string text, EventHandler fn)
            {
                ToolStripMenuItem i = new ToolStripMenuItem(text);
                i.Click += fn;
                menu.Items.Add(i);
            };
            add("打开小窗面板", delegate { if (_wv.Fallback) OpenInBrowser(); else ShowPanel(""); });
            add("录音转写（Subtitle Edit）", delegate { if (_wv.Fallback) OpenExternal(_baseUrl + "/voice"); else ShowPanel(_baseUrl + "/voice"); });
            add("复制最近转写全文", delegate { CopyLatestVoiceTranscript(); });
            add("打开录音归档目录", delegate { Act("voice", "openRoot", null, null); });
            menu.Items.Add(new ToolStripSeparator());
            add("群星音乐", delegate { OpenExternal(_baseUrl + "/music"); });
            add("Stream Deck 快捷面板", delegate { OpenExternal(_baseUrl + "/deck"); });
            ToolStripMenuItem miIsland = new ToolStripMenuItem("顶栏悬浮灵动岛");
            miIsland.Click += delegate
            {
                _island.Enabled = !_island.Enabled;
                SaveSettingPatch("island", _island.Enabled);
                if (!_island.Enabled) _island.Update(null, _hub.Online); else RefreshIsland();
            };
            menu.Items.Add(miIsland);
            menu.Items.Add(new ToolStripSeparator());
            add("本机终端", delegate { Act("system", "terminal", null, new Dictionary<string, object> { { "kind", "pc" } }); });
            add("平板 root 终端", delegate { Act("system", "terminal", "pad", new Dictionary<string, object> { { "kind", "root" } }); });
            add("投屏平板", delegate { Act("adb", "mirror", "pad", null); });
            add("在浏览器里打开", delegate { OpenExternal(_baseUrl + "/"); });
            menu.Items.Add(new ToolStripSeparator());
            add("重启中台", delegate { _hub.Stop(); Thread.Sleep(400); _hub.ResetThrottle(); _hub.Start(); _wv.Loaded = false; });
            ToolStripMenuItem miAuto = new ToolStripMenuItem("开机自动启动");
            miAuto.Click += delegate { Act("system", "autostart", null, new Dictionary<string, object> { { "on", !miAuto.Checked } }); };
            menu.Items.Add(miAuto);
            menu.Items.Add(new ToolStripSeparator());
            add("退出群星", delegate { System.Windows.Forms.Application.Exit(); });

            menu.Opening += delegate
            {
                string lnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "群星.lnk");
                miAuto.Checked = File.Exists(lnk);
                miIsland.Checked = _island.Enabled;
            };
            _tray.ContextMenuStrip = menu;
            _tray.MouseClick += delegate(object s, System.Windows.Forms.MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) { if (_wv.Fallback) OpenInBrowser(); else TogglePanel(); }
            };
        }

        private void DrainToasts()
        {
            if (File.Exists(_toastLog))
            {
                string[] lines = new string[0];
                try { lines = File.ReadAllLines(_toastLog, Encoding.UTF8); File.Delete(_toastLog); } catch { }
                Dictionary<string, object> last = null;
                foreach (string ln in lines)
                {
                    Dictionary<string, object> o = JsonUtil.ParseDict(ln);
                    if (o != null) last = o;
                }
                if (last != null) _toast.Show(last);
            }
            if (File.Exists(_toastCmd))
            {
                Dictionary<string, object> o = null;
                try { o = JsonUtil.ParseDict(File.ReadAllText(_toastCmd, Encoding.UTF8)); File.Delete(_toastCmd); } catch { }
                if (o != null && !string.IsNullOrEmpty(JsonUtil.Str(o, "body", ""))) _toast.Show(o);
            }
        }

        private void OnTick(object sender, EventArgs e)
        {
            _tick++;
            _http.Pump(Log);

            if (File.Exists(_appCmd))
            {
                string c = "";
                try { c = File.ReadAllText(_appCmd, Encoding.UTF8).Trim(); File.Delete(_appCmd); } catch { }
                if (c == "restart") { _restarting = true; System.Windows.Forms.Application.Exit(); return; }
            }
            if (File.Exists(_panelCmd))
            {
                string c = "";
                try { c = File.ReadAllText(_panelCmd, Encoding.UTF8).Trim(); File.Delete(_panelCmd); } catch { }
                if (c == "show") { if (_wv.Fallback) OpenInBrowser(); else ShowPanel(""); }
                else if (c == "hide") HidePanel();
                else if (c == "toggle") { if (_wv.Fallback) OpenInBrowser(); else TogglePanel(); }
                else if (c == "island") { _island.Enabled = !_island.Enabled; if (!_island.Enabled) _island.Update(null, _hub.Online); else RefreshIsland(); }
                else if (c.StartsWith("open:")) { string u = c.Substring(5); if (_wv.Fallback) OpenInBrowser(); else ShowPanel(u); }
            }

            DrainToasts();

            long st = 0;
            try { if (File.Exists(_setFile)) st = File.GetLastWriteTimeUtc(_setFile).Ticks; } catch { }
            if (st != _setStamp)
            {
                _setStamp = st;
                Dictionary<string, object> curS = GetSettings();
                if (_form.Visible) { PlacePanel(); ApplyBackdrop(); }
                bool wantIsl = JsonUtil.Bool(curS, "island", true);
                if (wantIsl != _island.Enabled)
                {
                    _island.Enabled = wantIsl;
                    if (!wantIsl) _island.Update(null, _hub.Online); else RefreshIsland();
                }
            }

            if (_tick % 14 == 1)
            {
                if (_hub.CheckAndRestart()) _wv.Loaded = false;
                else if (!_hub.HasProcess && _tick % 42 == 1 && !_hub.IsAlive()) { _hub.Start(); _wv.Loaded = false; }
            }
            if (!_wv.Fallback && !_wv.Loaded && _tick % 6 == 0 && _hub.IsAlive())
            {
                _hub.Online = true;
                _wv.LoadPage();
            }
            if (_wv.NavRetryAt.HasValue && (DateTime.Now - _wv.NavRetryAt.Value).TotalSeconds > 2)
            {
                _wv.NavRetryAt = null;
                _wv.LoadPage();
            }
            int islEvery = _island.VoiceBusy ? 5 : 9;
            if (_hub.Online && _island.Enabled && _tick % islEvery == 3) RefreshIsland();
            if (_tick % 28 == 2) RefreshTrayTip();
        }

        private void RefreshTrayTip()
        {
            _http.Request(_baseUrl + "/api/state", null, delegate(string res, string err)
            {
                if (!string.IsNullOrEmpty(err) || string.IsNullOrEmpty(res))
                {
                    _hub.Online = false;
                    _tray.Text = "群星 · 中台未连接";
                    _tray.Icon = _iconOff;
                    return;
                }
                Dictionary<string, object> j = JsonUtil.ParseDict(res);
                if (j == null) return;
                _hub.Online = true;
                List<string> parts = new List<string>();
                Dictionary<string, object> devs = JsonUtil.Dict(j, "devices");
                if (devs != null)
                {
                    foreach (KeyValuePair<string, object> kv in devs)
                    {
                        Dictionary<string, object> d = kv.Value as Dictionary<string, object>;
                        if (d == null || JsonUtil.Bool(d, "self", false) || JsonUtil.Bool(d, "discovered", false)) continue;
                        Dictionary<string, object> t = JsonUtil.Dict(d, "tailscale");
                        string txt = "离线";
                        if (t != null && JsonUtil.Bool(t, "online", false))
                        {
                            txt = JsonUtil.Str(t, "path", "") == "relay" ? "中继" : "直连";
                            int ms = JsonUtil.Int(t, "latencyMs", 0);
                            if (ms > 0) txt += " " + ms + "ms";
                        }
                        parts.Add(JsonUtil.Str(d, "name", kv.Key) + " " + txt);
                    }
                }
                string tip = parts.Count > 0 ? ("群星 · " + string.Join(" · ", parts.ToArray())) : "群星 · 在线";
                _tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
                _tray.Icon = _iconOk;
            }, 3500);
        }
    }

    internal static class Program
    {
        private static string _root;

        [STAThread]
        private static void Main(string[] args)
        {
            _root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            AppDomain.CurrentDomain.AssemblyResolve += OnResolve;

            bool waitRestart = false;
            if (args != null)
            {
                foreach (string a in args) if (a == "--restarting") waitRestart = true;
            }

            bool restartAfterExit = false;
            Mutex mutex = null;
            bool createdNew = false;
            try
            {
                int attempts = waitRestart ? 25 : 1;
                for (int i = 0; i < attempts; i++)
                {
                    mutex = new Mutex(false, @"Local\StarryConstellationApp", out createdNew);
                    if (createdNew) break;
                    mutex.Dispose();
                    mutex = null;
                    if (i + 1 < attempts) Thread.Sleep(100);
                }
                if (!createdNew)
                {
                    try { File.WriteAllText(Path.Combine(_root, "data", "panel.cmd"), "show"); } catch { }
                    return;
                }
                try { Native.SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch { }
                System.Windows.Forms.Application.EnableVisualStyles();
                System.Windows.Forms.Application.SetCompatibleTextRenderingDefault(false);
                restartAfterExit = RunApp();
            }
            finally
            {
                if (mutex != null) { try { mutex.Dispose(); } catch { } }
            }

            if (restartAfterExit)
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--restarting");
                    psi.WorkingDirectory = _root;
                    Process.Start(psi);
                }
                catch { }
            }
        }

        private static bool RunApp()
        {
            StarryApp app = new StarryApp(_root);
            return app.Run();
        }

        private static Assembly OnResolve(object sender, ResolveEventArgs args)
        {
            try
            {
                string simple = new AssemblyName(args.Name).Name;
                string cand = Path.Combine(_root, "app", "webview2", simple + ".dll");
                if (File.Exists(cand)) return Assembly.LoadFrom(cand);
            }
            catch { }
            return null;
        }
    }
}
