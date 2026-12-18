using LinuxWebTool.Contracts.Features.SelfUpdate.Contracts;

namespace LinuxWebTool.Infrastructure.Features.SelfUpdate;

/// <summary>活动 HTTP 请求计数器：由中间件在请求入口/出口成对调用。</summary>
public sealed class ActiveRequestTracker : IActiveRequestTracker
{
    private int _active;

    public int ActiveCount => Math.Max(0, Volatile.Read(ref _active));

    public void Enter() => Interlocked.Increment(ref _active);

    public void Exit() => Interlocked.Decrement(ref _active);

    public IDisposable Track()
    {
        Enter();
        return new Scope(this);
    }

    private sealed class Scope(ActiveRequestTracker owner) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                owner.Exit();
            }
        }
    }
}
