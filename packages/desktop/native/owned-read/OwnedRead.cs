using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;

// One read, one private job. Never reopen a process by PID.
internal static class OwnedRead {
    const string K = "kernel32.dll";
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x,y,w,h,cols,rows,attrs,flags;
        public short show, reservedSize;
        public IntPtr reserved2, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)] struct Child {
        public IntPtr process, thread;
        public int pid, tid;
    }
    [DllImport(K)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport(K)] static extern bool SetInformationJobObject(IntPtr job,int info,byte[] buffer,int size);
    [DllImport(K)] static extern bool QueryInformationJobObject(IntPtr job,int info,[Out] byte[] buffer,int size,IntPtr length);
    [DllImport(K)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport(K)] static extern bool TerminateJobObject(IntPtr job,int code);
    [DllImport(K)] static extern bool TerminateProcess(IntPtr process,int code);
    [DllImport(K)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(K)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport(K)] static extern bool GetExitCodeProcess(IntPtr process,out int code);
    [DllImport(K)] static extern IntPtr GetStdHandle(int id);
    [DllImport(K)] static extern bool SetHandleInformation(IntPtr handle,int mask,int flags);
    [DllImport(K,CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out Child child);
    static volatile bool cancelled;

    static int Main(string[] args) {
        if(args.Length!=1 || IntPtr.Size!=8) return 125;
        var job=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (64 bit), LimitFlags at offset 16.
        var limits=new byte[144];
        limits[17]=0x20;
        if(job==IntPtr.Zero || !SetInformationJobObject(job,9,limits,limits.Length)) return 125;
        var si=new Startup {size=Marshal.SizeOf(typeof(Startup)),flags=0x100,
            output=GetStdHandle(-11),error=GetStdHandle(-12)};
        if(!SetHandleInformation(GetStdHandle(-10),1,0)) return 125;
        var watch=new Thread(delegate() {
            try { Console.OpenStandardInput().ReadByte(); } catch(IOException) {}
            cancelled=true;
        });
        watch.IsBackground=true;
        watch.Start();
        string cmd=Path.Combine(Environment.SystemDirectory,"cmd.exe");
        var line=new StringBuilder("\""+cmd+"\" /d /v:off /s /c "+args[0]);
        Child child;
        // CREATE_SUSPENDED prevents even a fast CMD from spawning before attachment.
        if(!CreateProcessW(cmd,line,IntPtr.Zero,IntPtr.Zero,true,0x08000004,IntPtr.Zero,null,ref si,out child)) return 125;
        if(!AssignProcessToJobObject(job,child.process)) {
            TerminateProcess(child.process,125);
            WaitForSingleObject(child.process,1000);
            return 125;
        }
        if(cancelled || ResumeThread(child.thread)==uint.MaxValue) return 125;
        int code=125;
        while(!cancelled) {
            uint result=WaitForSingleObject(child.process,50);
            if(result==258) continue;
            if(result==0 && !GetExitCodeProcess(child.process,out code)) code=125;
            break;
        }
        // Query JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses before reporting.
        var accounting=new byte[48];
        for(int i=0;i<100;i++) {
            if(!QueryInformationJobObject(job,1,accounting,48,IntPtr.Zero)) return 125;
            if(BitConverter.ToUInt32(accounting,40)==0) return cancelled ? 124 : code;
            if(i==0 && !TerminateJobObject(job,124)) return 125;
            Thread.Sleep(10);
        }
        return 125;
    }
}
