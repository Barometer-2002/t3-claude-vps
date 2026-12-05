using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

class Launcher {
    [StructLayout(LayoutKind.Sequential)] struct STARTUPINFO { public int cb; public string reserved, desktop, title; public int x,y,xsize,ysize,xchars,ychars,fill,flags; public short show,reserved2; public IntPtr reservedPtr, stdin, stdout, stderr; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC { public long perProcess, perJob; public uint flags; public UIntPtr min, max; public uint active; public UIntPtr affinity; public uint priority, scheduling; }
    [StructLayout(LayoutKind.Sequential)] struct IO { public ulong a,b,c,d,e,f; }
    [StructLayout(LayoutKind.Sequential)] struct EXTENDED { public BASIC basic; public IO io; public UIntPtr processMemory, jobMemory, peakProcess, peakJob; }
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string n);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXTENDED i, uint l);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr t);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY sa, uint creation, uint flags, IntPtr template);
    [StructLayout(LayoutKind.Sequential)] struct SECURITY { public int length; public IntPtr descriptor; public bool inherit; }
    static string Quote(string s) { var b = new StringBuilder("\""); int n=0; foreach(char c in s) { if(c=='\\') { n++; continue; } if(c=='"') { b.Append('\\', n*2+1); b.Append(c); } else { b.Append('\\',n); b.Append(c); } n=0; } b.Append('\\',n*2); return b.Append('"').ToString(); }
    static int Main(string[] args) { IntPtr job=IntPtr.Zero, nul=IntPtr.Zero; PROCESS_INFORMATION pi=new PROCESS_INFORMATION(); try {
        bool supervise=args.Length>0 && args[0]=="supervise"; bool host=args.Length>0 && args[0]=="host";
        string exe; int start; string entry=null;
        if(supervise || host) { if(args.Length < (host?3:2)) throw new Exception("Missing executable or entry script"); exe=args[1]; start=host?3:2; if(host) entry=args[2]; }
        else { string dir=AppDomain.CurrentDomain.BaseDirectory; exe=File.ReadAllText(Path.Combine(dir,"node-path.txt")).Trim(); string f=Path.Combine(dir,"entry.txt"); entry=File.Exists(f)?File.ReadAllText(f).Trim():Path.Combine("t3","bridge.mjs"); if(!Path.IsPathRooted(entry)) entry=Path.Combine(dir,entry); start=0; }
        var cmd=new StringBuilder(Quote(exe)); if(entry!=null) cmd.Append(' ').Append(Quote(entry)); for(int i=start;i<args.Length;i++) cmd.Append(' ').Append(Quote(args[i]));
        job=CreateJobObject(IntPtr.Zero,null); if(job==IntPtr.Zero) throw new System.ComponentModel.Win32Exception(); var info=new EXTENDED(); info.basic.flags=0x2000; if(!SetInformationJobObject(job,9,ref info,(uint)Marshal.SizeOf(info))) throw new System.ComponentModel.Win32Exception();
        var si=new STARTUPINFO(); si.cb=Marshal.SizeOf(si); si.flags=0x100; si.stdout=GetStdHandle(-11); si.stderr=GetStdHandle(-12); si.stdin=GetStdHandle(-10);
        if(supervise) { var sa=new SECURITY(); sa.length=Marshal.SizeOf(sa); sa.inherit=true; nul=CreateFile("NUL",0x80000000,3,ref sa,3,0,IntPtr.Zero); if(nul==new IntPtr(-1)) throw new System.ComponentModel.Win32Exception(); si.stdin=nul; }
        if(!CreateProcess(exe,cmd,IntPtr.Zero,IntPtr.Zero,true,4,IntPtr.Zero,null,ref si,out pi)) throw new System.ComponentModel.Win32Exception();
        if(!AssignProcessToJobObject(job,pi.process)) { TerminateProcess(pi.process,1); throw new System.ComponentModel.Win32Exception(); }
        if(ResumeThread(pi.thread)==uint.MaxValue) { TerminateProcess(pi.process,1); throw new System.ComponentModel.Win32Exception(); }
        if(supervise) { IntPtr process=pi.process; var watcher=new Thread(delegate() { try { var input=Console.OpenStandardInput(); byte[] buf=new byte[256]; while(input.Read(buf,0,buf.Length)>0) {} } catch {} lock(typeof(Launcher)) { if(job!=IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; } } }); watcher.IsBackground=true; watcher.Start(); }
        WaitForSingleObject(pi.process,0xffffffff); uint code; GetExitCodeProcess(pi.process,out code); return unchecked((int)code);
    } catch(Exception e) { Console.Error.WriteLine(e.Message); return 1; } finally { lock(typeof(Launcher)) { if(job!=IntPtr.Zero) CloseHandle(job); } if(nul!=IntPtr.Zero && nul!=new IntPtr(-1)) CloseHandle(nul); if(pi.thread!=IntPtr.Zero) CloseHandle(pi.thread); if(pi.process!=IntPtr.Zero) CloseHandle(pi.process); } }
}
