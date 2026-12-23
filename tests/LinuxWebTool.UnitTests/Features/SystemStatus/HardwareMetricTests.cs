using System.Text.Json;
using LinuxWebTool.Contracts.Features.SystemStatus.Contracts;
using LinuxWebTool.Infrastructure.Features.SystemInfo.Platform;
using LinuxWebTool.WebHost.Composition;
using Xunit;

namespace LinuxWebTool.UnitTests.Features.SystemStatus;

public sealed class HardwareMetricTests
{
    [Fact]
    public void HardwareMetrics_RoundTripsThroughSourceGeneratedJsonContext()
    {
        var result = new SystemStatusResult
        {
            SampledAt = new DateTime(2026, 12, 23, 12, 0, 0),
            HardwareMetrics =
            [
                new HardwareMetric
                {
                    Id = "gpu0",
                    Kind = "gpu",
                    Name = "GPU 0",
                    Value = 37.5,
                    Used = 1024,
                    Total = 24564,
                    Unit = "%",
                    Status = "ok",
                    Source = "nvidia-smi",
                    Detail = "温度 56°C",
                },
                new HardwareMetric
                {
                    Id = "hwmon:coretemp:temp1",
                    Kind = "temperature",
                    Name = "Package id 0",
                    Value = 65.5,
                    Unit = "°C",
                    Status = "ok",
                    Source = "hwmon",
                },
            ],
        };

        var json = JsonSerializer.Serialize(result, AppJsonSerializerContext.Default.SystemStatusResult);
        Assert.Contains("\"hardwareMetrics\":[", json);
        Assert.Contains("\"id\":\"gpu0\"", json);
        Assert.Contains("\"value\":65.5", json);

        var restored = JsonSerializer.Deserialize(json, AppJsonSerializerContext.Default.SystemStatusResult);
        Assert.NotNull(restored);
        Assert.Equal(2, restored!.HardwareMetrics.Count);
        Assert.Equal("hwmon:coretemp:temp1", restored.HardwareMetrics[1].Id);
        Assert.Equal(65.5, restored.HardwareMetrics[1].Value);
        Assert.Equal("°C", restored.HardwareMetrics[1].Unit);
    }

    [Fact]
    public void SystemStatusResult_DefaultsToEmptyHardwareMetrics()
    {
        var result = new SystemStatusResult();
        Assert.Empty(result.HardwareMetrics);
        var json = JsonSerializer.Serialize(result, AppJsonSerializerContext.Default.SystemStatusResult);
        Assert.Contains("\"hardwareMetrics\":[]", json);
    }

    [Fact]
    public void HwmonProvider_ParsesTemperatureFanAndPowerSensors()
    {
        var root = CreateTempDir();
        try
        {
            var hwmon = Path.Combine(root, "hwmon0");
            Directory.CreateDirectory(hwmon);
            File.WriteAllText(Path.Combine(hwmon, "name"), "coretemp\n");
            File.WriteAllText(Path.Combine(hwmon, "temp1_label"), "Package id 0\n");
            File.WriteAllText(Path.Combine(hwmon, "temp1_input"), "65500\n");
            File.WriteAllText(Path.Combine(hwmon, "fan1_input"), "1200\n");
            File.WriteAllText(Path.Combine(hwmon, "power1_average"), "12500000\n");

            var metrics = HwmonProvider.ParseDirectory(root);
            var temp = Assert.Single(metrics, m => m.Id == "hwmon:coretemp:temp1");
            Assert.Equal("temperature", temp.Kind);
            Assert.Equal("Package id 0", temp.Name);
            Assert.Equal(65.5, temp.Value);
            Assert.Equal("°C", temp.Unit);
            Assert.Equal("hwmon", temp.Source);

            var fan = Assert.Single(metrics, m => m.Id == "hwmon:coretemp:fan1");
            Assert.Equal("fan", fan.Kind);
            Assert.Equal(1200, fan.Value);
            Assert.Equal("RPM", fan.Unit);

            var power = Assert.Single(metrics, m => m.Kind == "power");
            Assert.Equal(12.5, power.Value);
            Assert.Equal("W", power.Unit);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void ThermalZoneProvider_ParsesMillidegreesCelsius()
    {
        var root = CreateTempDir();
        try
        {
            var zone = Path.Combine(root, "thermal_zone0");
            Directory.CreateDirectory(zone);
            File.WriteAllText(Path.Combine(zone, "type"), "x86_pkg_temp\n");
            File.WriteAllText(Path.Combine(zone, "temp"), "72000\n");

            var metrics = ThermalZoneProvider.ParseDirectory(root);
            var item = Assert.Single(metrics);
            Assert.Equal("thermal:zone0", item.Id);
            Assert.Equal("temperature", item.Kind);
            Assert.Equal("x86_pkg_temp", item.Name);
            Assert.Equal(72.0, item.Value);
            Assert.Equal("°C", item.Unit);
            Assert.Equal("thermal", item.Source);
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public void NvidiaSmiProvider_ParsesCsvAndDegradesOnNa()
    {
        var output = "0, NVIDIA GeForce RTX 4090, 37, 1024, 24564, 56\n1, [N/A], [N/A], [N/A], [N/A], [N/A]\n";
        var metrics = NvidiaSmiProvider.ParseCsvOutput(output);
        var gpu = Assert.Single(metrics, m => m.Id == "gpu0");
        Assert.Equal("gpu", gpu.Kind);
        Assert.Equal("NVIDIA GeForce RTX 4090", gpu.Name);
        Assert.Equal(37, gpu.Value);
        Assert.Equal(1024, gpu.Used);
        Assert.Equal(24564, gpu.Total);
        Assert.Equal("%", gpu.Unit);
        Assert.Equal("nvidia-smi", gpu.Source);
        Assert.Contains("56", gpu.Detail);
        var temp = Assert.Single(metrics, m => m.Id == "gpu0:temperature");
        Assert.Equal(56, temp.Value);
        Assert.Equal("°C", temp.Unit);

        var gpu1 = Assert.Single(metrics, m => m.Id == "gpu1");
        Assert.Null(gpu1.Value);
        Assert.DoesNotContain(metrics, m => m.Id == "gpu1:temperature");
        Assert.Empty(NvidiaSmiProvider.ParseCsvOutput(""));
    }

    [Fact]
    public async Task CachedProvider_AppliesTtlNegativeCacheAndSingleFlight()
    {
        var now = new DateTime(2026, 12, 23, 0, 0, 0, DateTimeKind.Utc);
        var calls = 0;
        var gate = new TaskCompletionSource<IReadOnlyList<HardwareMetric>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var inner = new FakeProvider(async () =>
        {
            calls++;
            return await gate.Task;
        });
        using var cached = new CachedHardwareMetricProvider(
            [inner],
            ttl: TimeSpan.FromSeconds(10),
            negativeTtl: TimeSpan.FromSeconds(30),
            now: () => now);

        var first = cached.CollectAsync(CancellationToken.None);
        var second = cached.CollectAsync(CancellationToken.None);
        Assert.Equal(1, calls);
        gate.SetResult([new HardwareMetric { Id = "hwmon:x:temp1", Kind = "temperature", Value = 50 }]);
        var results = await Task.WhenAll(first, second);
        Assert.Equal(1, results[0].Count);
        Assert.Equal(1, calls);

        // TTL 内命中缓存
        now = now.AddSeconds(5);
        await cached.CollectAsync(CancellationToken.None);
        Assert.Equal(1, calls);

        // TTL 过期后重新采集
        now = now.AddSeconds(6);
        gate = new TaskCompletionSource<IReadOnlyList<HardwareMetric>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var refresh = cached.CollectAsync(CancellationToken.None);
        gate.SetResult([]);
        await refresh;
        Assert.Equal(2, calls);

        // 空结果为负缓存 30s
        now = now.AddSeconds(20);
        await cached.CollectAsync(CancellationToken.None);
        Assert.Equal(2, calls);
        now = now.AddSeconds(11);
        gate = new TaskCompletionSource<IReadOnlyList<HardwareMetric>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var retry = cached.CollectAsync(CancellationToken.None);
        gate.SetResult([]);
        await retry;
        Assert.Equal(3, calls);
    }

    private static string CreateTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "lwt-hw-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private sealed class FakeProvider(Func<Task<IReadOnlyList<HardwareMetric>>> collect) : IHardwareMetricProvider
    {
        public string Name => "fake";
        public bool IsAvailable() => true;
        public Task<IReadOnlyList<HardwareMetric>> CollectAsync(CancellationToken ct) => collect();
    }
}
