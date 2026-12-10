<# Launch the explicit desktop with its own permitted lifetime; never elevate or change a service. #>
function Start-DevelopmentApplication {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string] $AppBinary,
        [Parameter(Mandatory = $true)][string] $WorkingDirectory
    )
    if (-not ('Orchestra.DevelopmentApplicationLauncherV2' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Collections.Generic;
using System.Threading;
using System.Security.Principal;
using System.Runtime.InteropServices;
namespace Orchestra {
  public static class DevelopmentApplicationLauncherV2 {
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, out ProcessBasic information, uint size, IntPtr returned);
    [StructLayout(LayoutKind.Sequential)] struct ProcessBasic {
      public IntPtr Reserved1, Peb, Reserved2, Reserved3, ProcessId, ParentId;
    }
    [ComImport, Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39"), ClassInterface(ClassInterfaceType.None)]
    class ShellWindows {}
    [ComImport, Guid("85CB6900-4D95-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    interface ShellWindowCollection {
      [return: MarshalAs(UnmanagedType.IDispatch)]
      object FindWindowSW(ref object location, ref object root, int kind, out int window, int options);
    }
    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ShellServices {
      [return: MarshalAs(UnmanagedType.Interface)] object QueryService(ref Guid service, ref Guid type);
    }
    [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface DesktopBrowser {
      void GetWindow(); void ContextSensitiveHelp(); void InsertMenus(); void SetMenu();
      void RemoveMenus(); void SetStatusText(); void EnableModeless(); void TranslateAccelerator();
      void BrowseObject(); void GetViewStateStream(); void GetControlWindow(); void SendControlMessage();
      DesktopView QueryActiveShellView();
    }
    [ComImport, Guid("000214E3-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface DesktopView {
      void GetWindow(); void ContextSensitiveHelp(); void TranslateAccelerator(); void EnableModeless();
      void Activate(); void Refresh(); void CreateWindow(); void DestroyWindow();
      void GetCurrentInfo(); void AddPropertySheetPages(); void SaveViewState(); void SelectItem();
      [return: MarshalAs(UnmanagedType.Interface)] object GetItemObject(uint aspect, ref Guid type);
    }
    [ComImport, Guid("E7A1AF80-4D96-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    interface DesktopFolder {
      object Application { [return: MarshalAs(UnmanagedType.IDispatch)] get; }
    }
    [ComImport, Guid("A4C6892C-3BA9-11D2-9DEA-00C04FB16162"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    interface DesktopShell {
      void ShellExecute([MarshalAs(UnmanagedType.BStr)] string file,
        [MarshalAs(UnmanagedType.Struct)] object arguments, [MarshalAs(UnmanagedType.Struct)] object directory,
        [MarshalAs(UnmanagedType.Struct)] object verb, [MarshalAs(UnmanagedType.Struct)] object show);
    }

    // Ask the existing interactive desktop to open this exact GUI. The desktop
    // creates it in its own lifetime, with no caller token or job manipulation.
    static Process StartFromDesktop(string binary, string directory) {
      uint shellId;
      if (GetShellWindow() == IntPtr.Zero || GetWindowThreadProcessId(GetShellWindow(), out shellId) == 0)
        throw new InvalidOperationException("ORCHESTRA_DESKTOP_SHELL_UNAVAILABLE");
      using (var shellProcess = Process.GetProcessById((int)shellId)) {
        if (shellProcess.SessionId != Process.GetCurrentProcess().SessionId ||
            !String.Equals(shellProcess.MainModule.FileName, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"), StringComparison.OrdinalIgnoreCase))
          throw new InvalidOperationException("ORCHESTRA_DESKTOP_SHELL_INVALID");
        IntPtr shellToken;
        if (!OpenProcessToken(shellProcess.Handle, 8, out shellToken))
          throw new InvalidOperationException("ORCHESTRA_DESKTOP_SHELL_IDENTITY_UNAVAILABLE");
        try {
          using (var shellIdentity = new WindowsIdentity(shellToken))
          using (var callerIdentity = WindowsIdentity.GetCurrent())
            if (!shellIdentity.User.Equals(callerIdentity.User))
              throw new InvalidOperationException("ORCHESTRA_DESKTOP_SHELL_IDENTITY_CHANGED");
        } finally { CloseHandle(shellToken); }
        var prior = new HashSet<int>();
        foreach (var process in Process.GetProcessesByName("orchestra-app")) {
          using (process) { prior.Add(process.Id); }
        }
        object collection = null, desktop = null, browser = null, view = null, folder = null, application = null;
        try {
          collection = new ShellWindows();
          object location = 0, root = null; int window;
          desktop = ((ShellWindowCollection)collection).FindWindowSW(ref location, ref root, 8, out window, 1);
          var service = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
          var browserType = typeof(DesktopBrowser).GUID;
          browser = ((ShellServices)desktop).QueryService(ref service, ref browserType);
          view = ((DesktopBrowser)browser).QueryActiveShellView();
          var dispatch = new Guid("00020400-0000-0000-C000-000000000046");
          folder = ((DesktopView)view).GetItemObject(0, ref dispatch);
          application = ((DesktopFolder)folder).Application;
          ((DesktopShell)application).ShellExecute(binary, "", directory, "open", 1);
        } finally {
          foreach (var item in new object[] { application, folder, view, browser, desktop, collection })
            if (item != null && Marshal.IsComObject(item)) Marshal.ReleaseComObject(item);
        }
        var deadline = Stopwatch.StartNew();
        while (deadline.Elapsed < TimeSpan.FromSeconds(10)) {
          Process selected = null;
          foreach (var process in Process.GetProcessesByName("orchestra-app")) {
            bool keep = false;
            try {
              var pinned = process.Handle;
              ProcessBasic basic;
              if (!prior.Contains(process.Id) && process.SessionId == shellProcess.SessionId &&
                  String.Equals(process.MainModule.FileName, binary, StringComparison.OrdinalIgnoreCase) &&
                  NtQueryInformationProcess(pinned, 0, out basic, (uint)Marshal.SizeOf(typeof(ProcessBasic)), IntPtr.Zero) == 0 &&
                  basic.ParentId.ToInt64() == shellId && !process.HasExited) {
                if (selected != null) {
                  selected.Dispose();
                  throw new InvalidOperationException("ORCHESTRA_DESKTOP_LAUNCH_AMBIGUOUS");
                }
                selected = process; keep = true;
              }
            } finally { if (!keep) process.Dispose(); }
          }
          if (selected != null) return selected;
          Thread.Sleep(25);
        }
        throw new InvalidOperationException("ORCHESTRA_DESKTOP_LAUNCH_UNCONFIRMED");
      }
    }

    public static Process Start(string binary, string directory) {
      binary = Path.GetFullPath(binary); directory = Path.GetFullPath(directory);
      if (!String.Equals(Path.GetFileName(binary), "orchestra-app.exe", StringComparison.OrdinalIgnoreCase)
          || !File.Exists(binary) || (File.GetAttributes(binary) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0
          || !Directory.Exists(directory)) throw new InvalidOperationException("ORCHESTRA_LAUNCH_TARGET_INVALID");
      return StartFromDesktop(binary, directory);
    }
  }
}
'@
    }
    return [Orchestra.DevelopmentApplicationLauncherV2]::Start($AppBinary, $WorkingDirectory)
}
