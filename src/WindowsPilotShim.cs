using System;
using System.Diagnostics;
using System.IO;
using System.Text;

internal static class WindowsPilotShim {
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

    private static int Main(string[] args) {
        var node = Environment.GetEnvironmentVariable("CCODEX_WINDOWS_PILOT_NODE");
        var frontend = Environment.GetEnvironmentVariable("CCODEX_WINDOWS_PILOT_FRONTEND");
        try {
            if (!Path.IsPathRooted(node) || !Path.IsPathRooted(frontend) || !File.Exists(node) || !File.Exists(frontend))
                throw new InvalidOperationException();
            var arguments = new StringBuilder(Quote(frontend));
            foreach (string argument in args) arguments.Append(' ').Append(Quote(argument));
            var start = new ProcessStartInfo {
                FileName = node,
                Arguments = arguments.ToString(),
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using (var child = Process.Start(start)) {
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch {
            Console.Error.WriteLine("MyCodex Windows pilot: could not run the routed CLI frontend.");
            return 1;
        }
    }
}
