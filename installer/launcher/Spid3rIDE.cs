using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace Spid3rIDE
{
    internal static class NativeMethods
    {
        public const int ATTACH_PARENT_PROCESS = -1;
        public const int SW_MAXIMIZE = 3;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AttachConsole(int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool FreeConsole();

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    }

    internal static class Program
    {
        private static Process _bridgeProcess;
        private static StreamWriter _logWriter;
        private static readonly object _logLock = new object();
        private static string _appUrl = "http://127.0.0.1:5178";
        private static string _dataRoot = "";
        private static NotifyIcon _trayIcon;
        private static bool _exiting;

        [STAThread]
        private static int Main(string[] args)
        {
            string appDir = Path.GetDirectoryName(Application.ExecutablePath);
            if (string.IsNullOrEmpty(appDir))
            {
                appDir = AppDomain.CurrentDomain.BaseDirectory;
            }

            if (HasArg(args, "--version") || HasArg(args, "-v"))
            {
                WriteConsoleLine("ANSNEW IDE " + GetProductVersion());
                return 0;
            }

            if (HasArg(args, "--check"))
            {
                string checkError;
                if (!VerifyLayout(appDir, out checkError))
                {
                    WriteConsoleLine("CHECK FAILED: " + checkError);
                    return 1;
                }
                WriteConsoleLine("OK: " + appDir);
                return 0;
            }

            string layoutError;
            if (!VerifyLayout(appDir, out layoutError))
            {
                MessageBox.Show(
                    "ANSNEW IDE cannot start because a required runtime component is missing:\n\n" + layoutError,
                    "ANSNEW IDE",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return 1;
            }

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            _dataRoot = Path.Combine(localAppData, "ANSNEWIDE");
            string dataDir = Path.Combine(_dataRoot, "data");
            string projectsDir = Path.Combine(_dataRoot, "projects");
            string workspaceDir = Path.Combine(_dataRoot, "workspace");
            string aiConfigFile = Path.Combine(_dataRoot, "ai-config.json");
            string logFile = Path.Combine(_dataRoot, "bridge.log");

            Directory.CreateDirectory(_dataRoot);
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(projectsDir);
            SeedWorkspaceIfNeeded(Path.Combine(appDir, "workspace"), workspaceDir);

            bool createdNew;
            using (Mutex instanceMutex = new Mutex(true, "Local\\ANSNEWIDE_Launcher", out createdNew))
            {
                if (!createdNew)
                {
                    int existingPort = ResolveExistingPort();
                    string existingUrl = "http://127.0.0.1:" + existingPort;
                    if (ProbeBridge(existingUrl))
                    {
                        OpenIdeWindow(existingUrl, true);
                        return 0;
                    }
                }

                int port = ChoosePort();
                _appUrl = "http://127.0.0.1:" + port;

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                if (!StartBridge(appDir, port, dataDir, projectsDir, workspaceDir, aiConfigFile, logFile))
                {
                    return 1;
                }

                if (!WaitForBridgeReady(_appUrl, 25000))
                {
                    StopBridge();
                    MessageBox.Show(
                        "Timed out waiting for the ANSNEW IDE bridge server to start.\n\nSee log: " + logFile,
                        "ANSNEW IDE",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return 1;
                }

                SetupTrayIcon();
                OpenIdeWindow(_appUrl, false);

                Application.ApplicationExit += OnApplicationExit;
                Application.Run();
                StopBridge();
                return 0;
            }
        }

        private static bool HasArg(string[] args, string flag)
        {
            if (args == null) return false;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private static string GetProductVersion()
        {
            try
            {
                FileVersionInfo fvi = FileVersionInfo.GetVersionInfo(Application.ExecutablePath);
                if (!string.IsNullOrEmpty(fvi.ProductVersion)) return fvi.ProductVersion;
                if (!string.IsNullOrEmpty(fvi.FileVersion)) return fvi.FileVersion;
            }
            catch
            {
            }
            Version v = Assembly.GetExecutingAssembly().GetName().Version;
            return v != null ? v.ToString() : "0.1.0";
        }

        private static void WriteConsoleLine(string line)
        {
            bool attached = false;
            try
            {
                attached = NativeMethods.AttachConsole(NativeMethods.ATTACH_PARENT_PROCESS);
            }
            catch
            {
            }
            try
            {
                Console.WriteLine(line);
            }
            catch
            {
            }
            if (attached)
            {
                try { NativeMethods.FreeConsole(); } catch { }
            }
        }

        private static bool VerifyLayout(string appDir, out string error)
        {
            string[] required = new string[]
            {
                Path.Combine(appDir, Path.Combine("node", "node.exe")),
                Path.Combine(appDir, Path.Combine("server", "bridge.js")),
                Path.Combine(appDir, Path.Combine("dist", "index.html"))
            };
            for (int i = 0; i < required.Length; i++)
            {
                if (!File.Exists(required[i]))
                {
                    error = required[i];
                    return false;
                }
            }
            error = null;
            return true;
        }

        private static void SeedWorkspaceIfNeeded(string bundledWorkspace, string targetWorkspace)
        {
            try
            {
                if (!Directory.Exists(targetWorkspace))
                {
                    Directory.CreateDirectory(targetWorkspace);
                }
                string[] existing = Directory.GetFileSystemEntries(targetWorkspace);
                if (existing.Length == 0 && Directory.Exists(bundledWorkspace))
                {
                    CopyDirectory(bundledWorkspace, targetWorkspace);
                }
            }
            catch
            {
            }
        }

        private static void CopyDirectory(string sourceDir, string destDir)
        {
            Directory.CreateDirectory(destDir);
            string[] files = Directory.GetFiles(sourceDir);
            for (int i = 0; i < files.Length; i++)
            {
                string file = files[i];
                string name = Path.GetFileName(file);
                if (name.StartsWith("_ai_validate_", StringComparison.OrdinalIgnoreCase)) continue;
                File.Copy(file, Path.Combine(destDir, name), true);
            }
            string[] dirs = Directory.GetDirectories(sourceDir);
            for (int i = 0; i < dirs.Length; i++)
            {
                string dir = dirs[i];
                string name = Path.GetFileName(dir);
                if (string.Equals(name, ".git", StringComparison.OrdinalIgnoreCase)) continue;
                if (string.Equals(name, ".spid3r-ai", StringComparison.OrdinalIgnoreCase)) continue;
                if (string.Equals(name, "node_modules", StringComparison.OrdinalIgnoreCase)) continue;
                CopyDirectory(dir, Path.Combine(destDir, name));
            }
        }

        private static int ResolveExistingPort()
        {
            string envPort = Environment.GetEnvironmentVariable("PORT");
            int parsed;
            if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort, out parsed) && parsed > 0 && parsed < 65536)
            {
                return parsed;
            }
            return 5178;
        }

        private static int ChoosePort()
        {
            int preferred = ResolveExistingPort();
            if (IsPortAvailable(preferred)) return preferred;

            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                int port = ((IPEndPoint)listener.LocalEndpoint).Port;
                return port;
            }
            catch
            {
                return preferred;
            }
            finally
            {
                if (listener != null)
                {
                    try { listener.Stop(); } catch { }
                }
            }
        }

        private static bool IsPortAvailable(int port)
        {
            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
                return true;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (listener != null)
                {
                    try { listener.Stop(); } catch { }
                }
            }
        }

        private static bool StartBridge(
            string appDir,
            int port,
            string dataDir,
            string projectsDir,
            string workspaceDir,
            string aiConfigFile,
            string logFile
        )
        {
            try
            {
                _logWriter = new StreamWriter(logFile, false, Encoding.UTF8);
                _logWriter.AutoFlush = true;
            }
            catch
            {
                _logWriter = null;
            }

            string nodeExe = Path.Combine(appDir, Path.Combine("node", "node.exe"));
            string bridgeJs = Path.Combine(appDir, Path.Combine("server", "bridge.js"));

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "\"" + bridgeJs + "\"";
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            psi.EnvironmentVariables["PORT"] = port.ToString();
            psi.EnvironmentVariables["HOST"] = "127.0.0.1";
            psi.EnvironmentVariables["SPID3R_NO_OPEN"] = "1";
            psi.EnvironmentVariables["SPID3R_DATA_DIR"] = dataDir;
            psi.EnvironmentVariables["SPID3R_PROJECTS_DIR"] = projectsDir;
            psi.EnvironmentVariables["SPID3R_WORKSPACE"] = workspaceDir;
            psi.EnvironmentVariables["SPID3R_AI_CONFIG"] = aiConfigFile;

            try
            {
                _bridgeProcess = new Process();
                _bridgeProcess.StartInfo = psi;
                _bridgeProcess.EnableRaisingEvents = true;
                _bridgeProcess.OutputDataReceived += OnBridgeLog;
                _bridgeProcess.ErrorDataReceived += OnBridgeLog;
                _bridgeProcess.Exited += OnBridgeExited;
                _bridgeProcess.Start();
                _bridgeProcess.BeginOutputReadLine();
                _bridgeProcess.BeginErrorReadLine();
                return true;
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Failed to launch ANSNEW IDE bridge server:\n\n" + ex.Message,
                    "ANSNEW IDE",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return false;
            }
        }

        private static void OnBridgeLog(object sender, DataReceivedEventArgs e)
        {
            if (string.IsNullOrEmpty(e.Data)) return;
            lock (_logLock)
            {
                if (_logWriter != null)
                {
                    try { _logWriter.WriteLine(e.Data); } catch { }
                }
            }
        }

        private static void OnBridgeExited(object sender, EventArgs e)
        {
            if (_exiting) return;
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.ShowBalloonTip(3000, "ANSNEW IDE", "The local bridge server stopped.", ToolTipIcon.Warning);
                }
            }
            catch
            {
            }
        }

        private static bool ProbeBridge(string baseUrl)
        {
            HttpWebRequest req = null;
            try
            {
                req = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/info");
                req.Method = "GET";
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)res.StatusCode != 200) return false;
                    using (Stream stream = res.GetResponseStream())
                    {
                        if (stream == null) return false;
                        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            string body = reader.ReadToEnd();
                            return body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                        }
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool WaitForBridgeReady(string baseUrl, int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (_bridgeProcess != null && _bridgeProcess.HasExited)
                {
                    return false;
                }
                if (ProbeBridge(baseUrl))
                {
                    return true;
                }
                Thread.Sleep(200);
            }
            return false;
        }

        private static void OpenIdeWindow(string url)
        {
            OpenIdeWindow(url, false);
        }

        private static void OpenIdeWindow(string url, bool waitForMaximize)
        {
            string browserProfileDir = string.IsNullOrEmpty(_dataRoot)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ANSNEWIDE", "browser-profile")
                : Path.Combine(_dataRoot, "browser-profile");
            try
            {
                Directory.CreateDirectory(browserProfileDir);
            }
            catch
            {
            }

            HashSet<IntPtr> existingWindows = SnapshotVisibleWindows();
            Rectangle workArea = Screen.PrimaryScreen != null
                ? Screen.PrimaryScreen.WorkingArea
                : new Rectangle(0, 0, 1920, 1080);
            int winW = Math.Max(1024, workArea.Width);
            int winH = Math.Max(700, workArea.Height);

            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };

            for (int i = 0; i < candidates.Length; i++)
            {
                string exe = candidates[i];
                if (!string.IsNullOrEmpty(exe) && File.Exists(exe))
                {
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo();
                        psi.FileName = exe;
                        psi.Arguments =
                            "--user-data-dir=\"" + browserProfileDir + "\"" +
                            " --app=" + url +
                            " --new-window" +
                            " --start-maximized" +
                            " --window-position=" + workArea.Left + "," + workArea.Top +
                            " --window-size=" + winW + "," + winH +
                            " --no-first-run" +
                            " --no-default-browser-check" +
                            " --disable-background-mode";
                        psi.UseShellExecute = false;
                        psi.WindowStyle = ProcessWindowStyle.Maximized;
                        Process launched = Process.Start(psi);
                        StartMaximizeWatcher(launched, existingWindows, url, waitForMaximize);
                        return;
                    }
                    catch
                    {
                    }
                }
            }

            try
            {
                ProcessStartInfo fallback = new ProcessStartInfo();
                fallback.FileName = url;
                fallback.UseShellExecute = true;
                fallback.WindowStyle = ProcessWindowStyle.Maximized;
                Process launchedFallback = Process.Start(fallback);
                StartMaximizeWatcher(launchedFallback, existingWindows, url, waitForMaximize);
            }
            catch
            {
            }
        }

        private static HashSet<IntPtr> SnapshotVisibleWindows()
        {
            HashSet<IntPtr> handles = new HashSet<IntPtr>();
            try
            {
                NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
                {
                    if (NativeMethods.IsWindowVisible(hWnd))
                    {
                        handles.Add(hWnd);
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch
            {
            }
            return handles;
        }

        private static void StartMaximizeWatcher(Process launched, HashSet<IntPtr> existingWindows, string url, bool waitForMaximize)
        {
            int launchedPid = -1;
            try
            {
                if (launched != null) launchedPid = launched.Id;
            }
            catch
            {
            }

            string hostPortToken = "";
            try
            {
                Uri parsed;
                if (Uri.TryCreate(url, UriKind.Absolute, out parsed))
                {
                    hostPortToken = parsed.Authority;
                }
            }
            catch
            {
            }

            Thread watcher = new Thread(delegate()
            {
                try
                {
                    Stopwatch sw = Stopwatch.StartNew();
                    IntPtr target = IntPtr.Zero;
                    int stableZoomChecks = 0;

                    while (sw.ElapsedMilliseconds < 8000)
                    {
                        target = FindCandidateWindow(launchedPid, existingWindows, hostPortToken);
                        if (target != IntPtr.Zero)
                        {
                            if (!NativeMethods.IsZoomed(target))
                            {
                                NativeMethods.ShowWindow(target, NativeMethods.SW_MAXIMIZE);
                                NativeMethods.SetForegroundWindow(target);
                                stableZoomChecks = 0;
                            }
                            else
                            {
                                stableZoomChecks++;
                                if (stableZoomChecks >= 4)
                                {
                                    break;
                                }
                            }
                        }
                        Thread.Sleep(120);
                    }
                }
                catch
                {
                }
            });
            watcher.IsBackground = !waitForMaximize;
            watcher.Start();
            if (waitForMaximize)
            {
                try
                {
                    watcher.Join(4500);
                }
                catch
                {
                }
            }
        }

        private static IntPtr FindCandidateWindow(int launchedPid, HashSet<IntPtr> existingWindows, string hostPortToken)
        {
            IntPtr priorityMatch = IntPtr.Zero;
            IntPtr titleMatch = IntPtr.Zero;

            NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!NativeMethods.IsWindowVisible(hWnd)) return true;

                StringBuilder titleSb = new StringBuilder(256);
                NativeMethods.GetWindowText(hWnd, titleSb, titleSb.Capacity);
                string title = titleSb.ToString();

                bool isNewWindow = existingWindows == null || !existingWindows.Contains(hWnd);

                if (isNewWindow)
                {
                    if (launchedPid > 0)
                    {
                        uint pid;
                        NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                        if (pid == (uint)launchedPid && !string.IsNullOrEmpty(title))
                        {
                            priorityMatch = hWnd;
                            return false;
                        }
                    }

                    StringBuilder classSb = new StringBuilder(128);
                    NativeMethods.GetClassName(hWnd, classSb, classSb.Capacity);
                    string cls = classSb.ToString();
                    if (string.Equals(cls, "Chrome_WidgetWin_1", StringComparison.Ordinal) && !string.IsNullOrEmpty(title))
                    {
                        if (title.IndexOf("ANSNEW IDE", StringComparison.OrdinalIgnoreCase) >= 0 ||
                            (!string.IsNullOrEmpty(hostPortToken) && title.IndexOf(hostPortToken, StringComparison.OrdinalIgnoreCase) >= 0))
                        {
                            priorityMatch = hWnd;
                            return false;
                        }
                    }
                }

                if (titleMatch == IntPtr.Zero &&
                    !string.IsNullOrEmpty(title) &&
                    title.IndexOf("ANSNEW IDE", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    titleMatch = hWnd;
                }

                return true;
            }, IntPtr.Zero);

            return priorityMatch != IntPtr.Zero ? priorityMatch : titleMatch;
        }

        private static void SetupTrayIcon()
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem openItem = new ToolStripMenuItem("Open ANSNEW IDE");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenIdeWindow(_appUrl); };

            ToolStripMenuItem browserItem = new ToolStripMenuItem("Open in Default Browser");
            browserItem.Click += delegate
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = _appUrl;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch
                {
                }
            };

            ToolStripMenuItem dataItem = new ToolStripMenuItem("Open Data Folder");
            dataItem.Click += delegate
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = _dataRoot;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch
                {
                }
            };

            ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit ANSNEW IDE");
            exitItem.Click += delegate { ExitGracefully(); };

            menu.Items.Add(openItem);
            menu.Items.Add(browserItem);
            menu.Items.Add(dataItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon();
            _trayIcon.Text = "ANSNEW IDE (" + _appUrl + ")";
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Icon = LoadTrayIcon();
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += delegate { OpenIdeWindow(_appUrl); };
        }

        /// <summary>
        /// Loads the compact 4-shape tray mark embedded in this executable so it
        /// stays legible at tray size (the exe's own icon remains the company logo).
        /// </summary>
        private static Icon LoadTrayIcon()
        {
            try
            {
                using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Spid3rIDE.tray.ico"))
                {
                    if (stream != null)
                    {
                        return new Icon(stream, SystemInformation.SmallIconSize);
                    }
                }
            }
            catch
            {
            }

            try
            {
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                return SystemIcons.Application;
            }
        }

        private static void ExitGracefully()
        {
            _exiting = true;
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                    _trayIcon = null;
                }
            }
            catch
            {
            }
            StopBridge();
            Application.ExitThread();
        }

        private static void OnApplicationExit(object sender, EventArgs e)
        {
            _exiting = true;
            try
            {
                if (_trayIcon != null)
                {
                    _trayIcon.Visible = false;
                    _trayIcon.Dispose();
                    _trayIcon = null;
                }
            }
            catch
            {
            }
            StopBridge();
        }

        private static void StopBridge()
        {
            Process proc = _bridgeProcess;
            _bridgeProcess = null;
            if (proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        ProcessStartInfo tk = new ProcessStartInfo();
                        tk.FileName = "taskkill";
                        tk.Arguments = "/PID " + proc.Id + " /T /F";
                        tk.UseShellExecute = false;
                        tk.CreateNoWindow = true;
                        using (Process killer = Process.Start(tk))
                        {
                            if (killer != null) killer.WaitForExit(3000);
                        }
                    }
                }
                catch
                {
                    try { if (!proc.HasExited) proc.Kill(); } catch { }
                }
                try { proc.Dispose(); } catch { }
            }

            lock (_logLock)
            {
                if (_logWriter != null)
                {
                    try { _logWriter.Dispose(); } catch { }
                    _logWriter = null;
                }
            }
        }
    }
}
