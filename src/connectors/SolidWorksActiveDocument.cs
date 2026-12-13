using System;
using System.Diagnostics;
using System.Runtime.InteropServices.ComTypes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using SolidWorks.Interop.sldworks;

namespace OpenEngineeringMcp
{
    public static class SolidWorksActiveDocument
    {
        [DllImport("ole32.dll")]
        private static extern int CreateBindCtx(uint reserved, out IBindCtx context);

        public static object InspectTarget(bool configurations)
        {
            return ReadDocument(configurations, null);
        }

        public static object Read(bool configurations, string expectedToken)
        {
            if (String.IsNullOrEmpty(expectedToken)) throw new ArgumentException("A document token is required.");
            return ReadDocument(configurations, expectedToken);
        }

        public static object ReadPartUnits(string expectedToken)
        {
            return ReadDocument(true, expectedToken, true);
        }

        private static object ReadDocument(bool configurations, string expectedToken, bool units = false)
        {
            int sessionId;
            using (var current = Process.GetCurrentProcess()) sessionId = current.SessionId;
            int expectedPid = 0;
            long processStarted = 0;
            int visibleProcesses = 0;
            foreach (var process in Process.GetProcessesByName("SLDWORKS"))
            {
                using (process)
                {
                    if (process.SessionId != sessionId) continue;
                    expectedPid = process.Id;
                    processStarted = process.StartTime.ToUniversalTime().Ticks;
                    visibleProcesses++;
                }
            }

            if (visibleProcesses != 1)
                return new { state = visibleProcesses == 0 ? "session_unavailable" : "multiple_sessions" };

            ISldWorks session = FindRegisteredSession(expectedPid);
            try
            {
                if (session == null)
                    session = Marshal.GetActiveObject("SldWorks.Application") as ISldWorks;
            }
            catch (COMException error)
            {
                if (error.ErrorCode != unchecked((int)0x800401E3)) throw;
                return new { state = "session_unavailable" };
            }

            if (session == null) return new { state = "session_unavailable" };

            var document = session.ActiveDoc as IModelDoc2;
            if (document == null)
                return new { state = "no_active_document" };

            int documentType = document.GetType();
            if (configurations && documentType != 1) return new { state = "not_a_part" };
            var path = document.GetPathName();
            if (String.IsNullOrEmpty(path)) return new { state = "unsaved_document" };

            var token = DocumentToken(expectedPid, processStarted, documentType, path);
            if (expectedToken == null) return new { state = "ready", token = token, title = document.GetTitle() };
            if (!String.Equals(expectedToken, token, StringComparison.Ordinal))
                return new { state = "document_changed" };

            if (units)
            {
                int code = document.LengthUnit;
                var constantsPath = System.IO.Path.Combine(
                    System.IO.Path.GetDirectoryName(System.Environment.GetEnvironmentVariable("OPEN_ENGINEERING_SOLIDWORKS_INTEROP")),
                    "SolidWorks.Interop.swconst.dll");
                var constants = System.Reflection.Assembly.LoadFrom(constantsPath);
                var unitType = constants.GetType("SolidWorks.Interop.swconst.swLengthUnit_e", true);
                return new {
                    state = "active",
                    lengthUnitCode = code,
                    lengthUnitName = Enum.GetName(unitType, code) ?? "unknown"
                };
            }

            if (configurations)
            {
                var manager = document.ConfigurationManager;
                var active = manager == null ? null : manager.ActiveConfiguration;
                if (active == null) return new { state = "no_active_configuration" };
                return new {
                    state = "active",
                    configurationCount = document.GetConfigurationCount(),
                    activeConfiguration = active.Name
                };
            }

            string type;
            switch (documentType)
            {
                case 1: type = "part"; break;
                case 2: type = "assembly"; break;
                case 3: type = "drawing"; break;
                default: type = "other"; break;
            }

            return new { state = "active", title = document.GetTitle(), type = type };
        }

        private static string DocumentToken(int processId, long processStarted, int documentType, string path)
        {
            var format = System.Globalization.CultureInfo.InvariantCulture;
            var scope = processId.ToString(format) + ":" + processStarted.ToString(format)
                + ":" + documentType.ToString(format) + ":" + path;
            using (var hash = SHA256.Create())
            {
                return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(scope)))
                    .Replace("-", "").ToLowerInvariant();
            }
        }

        private static ISldWorks FindRegisteredSession(int processId)
        {
            IBindCtx context;
            Marshal.ThrowExceptionForHR(CreateBindCtx(0, out context));
            IRunningObjectTable table = null;
            IEnumMoniker entries = null;
            try
            {
                context.GetRunningObjectTable(out table);
                table.EnumRunning(out entries);
                var entry = new IMoniker[1];
                string expected = "SolidWorks_PID_" + processId.ToString(System.Globalization.CultureInfo.InvariantCulture);
                while (entries.Next(1, entry, IntPtr.Zero) == 0)
                {
                    try
                    {
                        string name;
                        entry[0].GetDisplayName(context, null, out name);
                        if (!String.Equals(name, expected, StringComparison.OrdinalIgnoreCase)) continue;
                        object session;
                        if (table.GetObject(entry[0], out session) == 0)
                            return session as ISldWorks;
                    }
                    catch (UnauthorizedAccessException)
                    {
                        // Another integrity level can make a registration inaccessible.
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(entry[0]);
                    }
                }
                return null;
            }
            finally
            {
                if (entries != null) Marshal.ReleaseComObject(entries);
                if (table != null) Marshal.ReleaseComObject(table);
                Marshal.ReleaseComObject(context);
            }
        }
    }
}
