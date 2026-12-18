namespace LinuxWebTool.WebHost;

public static class Program
{
    public static Task Main(string[] args)
    {
        System.Text.Encoding.RegisterProvider(System.Text.CodePagesEncodingProvider.Instance);
        return Composition.LinuxWebToolApplication.RunAsync(args);
    }
}
