using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class WindowsPilotShim {
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx {
        public StartupInfo Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value,
        IntPtr size, IntPtr previousValue, IntPtr previousSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder arguments,
        IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags, IntPtr environment,
        string directory, ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    private static string Quote(string argument) {
        var quoted = new StringBuilder();
        quoted.Append('"');
        int backslashes = 0;
        foreach (char character in argument) {
            if (character == '\\') {
                backslashes++;
                continue;
            }
            if (character == '"') quoted.Append('\\', backslashes + 1);
            quoted.Append('\\', backslashes);
            quoted.Append(character);
            backslashes = 0;
        }
        quoted.Append('\\', backslashes * 2);
        quoted.Append('"');
        return quoted.ToString();
    }

    private static ProcessInformation Start(string node, StringBuilder arguments) {
        const int startfUseStdHandles = 0x100;
        const uint extendedStartupInfo = 0x00080000, createNoWindow = 0x08000000, duplicateSameAccess = 2;
        var handleListAttribute = new IntPtr(0x00020002);
        IntPtr list = IntPtr.Zero, values = IntPtr.Zero, bytes = IntPtr.Zero;
        var kinds = new int[] { -10, -11, -12 }; // STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE
        var handles = new IntPtr[kinds.Length];
        bool initialized = false;
        try {
            IntPtr current = GetCurrentProcess();
            for (int index = 0; index < handles.Length; index++) {
                IntPtr original = GetStdHandle(kinds[index]);
                if (original == IntPtr.Zero || original == new IntPtr(-1))
                    throw new InvalidOperationException("Missing standard stream handle.");
                if (!DuplicateHandle(current, original, current, out handles[index], 0, true, duplicateSameAccess))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            if (bytes == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            list = Marshal.AllocHGlobal(bytes);
            if (!InitializeProcThreadAttributeList(list, 1, 0, ref bytes))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            initialized = true;
            int handleBytes = handles.Length * IntPtr.Size;
            values = Marshal.AllocHGlobal(handleBytes);
            Marshal.Copy(handles, 0, values, handles.Length);
            if (!UpdateProcThreadAttribute(list, 0, handleListAttribute, values, new IntPtr(handleBytes), IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error());

            var startup = new StartupInfoEx {
                Info = new StartupInfo {
                    Size = Marshal.SizeOf(typeof(StartupInfoEx)), Flags = startfUseStdHandles,
                    Input = handles[0], Output = handles[1], Error = handles[2]
                },
                Attributes = list
            };
            ProcessInformation process;
            if (!CreateProcessW(node, arguments, IntPtr.Zero, IntPtr.Zero, true, extendedStartupInfo | createNoWindow,
                IntPtr.Zero, null, ref startup, out process)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return process;
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (values != IntPtr.Zero) Marshal.FreeHGlobal(values);
            foreach (IntPtr handle in handles) if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }

    private static int Main(string[] args) {
        var node = Environment.GetEnvironmentVariable("CCODEX_WINDOWS_PILOT_NODE");
        var frontend = Environment.GetEnvironmentVariable("CCODEX_WINDOWS_PILOT_FRONTEND");
        try {
            if (!Path.IsPathRooted(node) || !Path.IsPathRooted(frontend) || !File.Exists(node) || !File.Exists(frontend))
                throw new InvalidOperationException();
            var arguments = new StringBuilder(Quote(node)).Append(' ').Append(Quote(frontend));
            foreach (string argument in args) arguments.Append(' ').Append(Quote(argument));
            var child = Start(node, arguments);
            CloseHandle(child.Thread);
            try {
                uint exitCode;
                if (WaitForSingleObject(child.Process, UInt32.MaxValue) != 0 ||
                    !GetExitCodeProcess(child.Process, out exitCode))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                return unchecked((int)exitCode);
            } finally {
                CloseHandle(child.Process);
            }
        } catch {
            Console.Error.WriteLine("MyCodex Windows pilot: could not run the routed CLI frontend.");
            return 1;
        }
    }
}
