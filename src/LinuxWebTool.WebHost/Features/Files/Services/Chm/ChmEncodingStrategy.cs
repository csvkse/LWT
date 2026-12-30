using System.Text;
using System.Text.RegularExpressions;

namespace LinuxWebTool.WebHost.Features.Files.Services.Chm;

public interface IChmEncodingStrategy
{
    Encoding DetectEncoding(int? lcid, ReadOnlySpan<byte> sample);
    ChmSystemMetadata ParseSystemMetadata(ReadOnlySpan<byte> systemBytes);
}

/// <summary>
/// CHM 编码探测策略：BOM -> HTML meta charset -> #SYSTEM LCID -> UTF-8 合法性验证 -> GB18030/UTF-8 回退。
/// </summary>
public sealed partial class ChmEncodingStrategy : IChmEncodingStrategy
{
    static ChmEncodingStrategy()
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
    }

    [GeneratedRegex(@"charset\s*=\s*[""']?\s*([a-zA-Z0-9_\-]+)", RegexOptions.IgnoreCase)]
    private static partial Regex MetaCharsetRegex();

    public Encoding DetectEncoding(int? lcid, ReadOnlySpan<byte> sample)
    {
        if (sample.Length >= 3 && sample[0] == 0xEF && sample[1] == 0xBB && sample[2] == 0xBF)
            return Encoding.UTF8;
        if (sample.Length >= 2 && sample[0] == 0xFF && sample[1] == 0xFE)
            return Encoding.Unicode;
        if (sample.Length >= 2 && sample[0] == 0xFE && sample[1] == 0xFF)
            return Encoding.BigEndianUnicode;

        var headLen = Math.Min(sample.Length, 4096);
        if (headLen > 0)
        {
            var asciiHead = Encoding.ASCII.GetString(sample[..headLen]);
            var match = MetaCharsetRegex().Match(asciiHead);
            if (match.Success && TryGetEncoding(match.Groups[1].Value, out var metaEnc))
            {
                return metaEnc;
            }
        }

        if (lcid.HasValue && TryEncodingFromLcid(lcid.Value, out var lcidEnc))
        {
            return lcidEnc;
        }

        if (IsValidUtf8(sample))
        {
            return Encoding.UTF8;
        }

        return TryGetEncoding("gb18030", out var gb) ? gb : Encoding.UTF8;
    }

    public ChmSystemMetadata ParseSystemMetadata(ReadOnlySpan<byte> systemBytes)
    {
        string? title = null;
        string? defaultTopic = null;
        string? contentsFile = null;
        int? lcid = null;

        if (systemBytes.Length < 4)
        {
            return new ChmSystemMetadata(title, defaultTopic, contentsFile, lcid);
        }

        // #SYSTEM 头部前 4 字节为版本号，后续为 [uint16 code][uint16 len][payload...]
        var offset = 4;
        var entries = new List<(ushort Code, byte[] Payload)>();
        while (offset + 4 <= systemBytes.Length)
        {
            var code = BitConverter.ToUInt16(systemBytes.Slice(offset, 2));
            var len = BitConverter.ToUInt16(systemBytes.Slice(offset + 2, 2));
            offset += 4;
            if (offset + len > systemBytes.Length) break;

            var payload = systemBytes.Slice(offset, len).ToArray();
            offset += len;

            if (code == 4 && payload.Length >= 4)
            {
                lcid = BitConverter.ToInt32(payload, 0);
            }

            entries.Add((code, payload));
        }

        Encoding? lcidEnc = null;
        var hasLcid = lcid.HasValue && TryEncodingFromLcid(lcid.Value, out lcidEnc);
        var enc = hasLcid
            ? lcidEnc!
            : (TryGetEncoding("gb18030", out var gb) ? gb : Encoding.UTF8);

        foreach (var (code, payload) in entries)
        {
            switch (code)
            {
                case 0: // Contents file (.hhc)
                    contentsFile = DecodeNullTerminated(payload, enc, preferFallback: hasLcid);
                    break;
                case 2: // Default topic
                    defaultTopic = DecodeNullTerminated(payload, enc, preferFallback: hasLcid);
                    break;
                case 3: // Title
                    title = DecodeNullTerminated(payload, enc, preferFallback: hasLcid);
                    break;
            }
        }

        return new ChmSystemMetadata(title, defaultTopic, contentsFile, lcid);
    }

    private static string? DecodeNullTerminated(byte[] payload, Encoding fallback, bool preferFallback)
    {
        var end = Array.IndexOf(payload, (byte)0);
        var slice = end >= 0 ? payload.AsSpan(0, end) : payload.AsSpan();
        if (slice.Length == 0) return null;
        var enc = preferFallback ? fallback : (IsValidUtf8(slice) ? Encoding.UTF8 : fallback);
        return enc.GetString(slice).Trim();
    }

    private static bool TryEncodingFromLcid(int lcid, out Encoding encoding)
    {
        var name = (lcid & 0xFFFF) switch
        {
            0x0804 or 0x1004 => "gb18030",
            0x0404 or 0x0C04 or 0x1404 => "big5",
            0x0411 => "shift_jis",
            0x0412 => "euc-kr",
            0x0419 => "windows-1251",
            _ => "windows-1252",
        };
        return TryGetEncoding(name, out encoding);
    }

    private static bool TryGetEncoding(string name, out Encoding encoding)
    {
        try
        {
            var normalized = name.Trim().ToLowerInvariant() switch
            {
                "gb2312" or "gbk" => "gb18030",
                "utf8" => "utf-8",
                var other => other,
            };
            encoding = Encoding.GetEncoding(normalized);
            return true;
        }
        catch
        {
            encoding = Encoding.UTF8;
            return false;
        }
    }

    private static bool IsValidUtf8(ReadOnlySpan<byte> bytes)
    {
        var strictUtf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
        try
        {
            _ = strictUtf8.GetCharCount(bytes);
            return true;
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }
}
