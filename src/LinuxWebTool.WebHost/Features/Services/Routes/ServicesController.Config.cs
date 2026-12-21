using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using LinuxWebTool.Contracts.Features.Services.Contracts;
using LinuxWebTool.Infrastructure.Features.Services.Adapters.Host;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace LinuxWebTool.WebHost.Features.Services.Routes;

public partial class ServicesController
{
    [HttpGet("Config/Ssh")]
    public async Task<IResult> GetSshConfig(CancellationToken cancellationToken)
    {
        var cfg = await configAdapter.GetSshConfigAsync(cancellationToken);
        return Ok(cfg);
    }

    [HttpPost("Config/Ssh")]
    public async Task<IResult> UpdateSshConfig([FromBody] UpdateSshConfigRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSshConfigAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba")]
    public async Task<IResult> GetSambaConfig(CancellationToken cancellationToken)
    {
        var cfg = await configAdapter.GetSambaConfigAsync(cancellationToken);
        return Ok(cfg);
    }

    [HttpPost("Config/Samba")]
    public async Task<IResult> UpdateSambaConfig([FromBody] SaveSambaConfigRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.SaveSambaConfigAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> GetSambaShare(string shareName, CancellationToken cancellationToken)
    {
        var share = await configAdapter.GetSambaShareAsync(shareName, cancellationToken);
        return share != null ? Ok(share) : NotFound(new MessageResponse($"未找到共享 [{shareName}]"));
    }

    [HttpPost("Config/Samba/Shares")]
    public async Task<IResult> CreateSambaShare([FromBody] SaveSingleSambaShareRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.CreateSambaShareAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPut("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> UpdateSambaShare(string shareName, [FromBody] SaveSingleSambaShareRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSambaShareAsync(shareName, request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpDelete("Config/Samba/Shares/{shareName}")]
    public async Task<IResult> DeleteSambaShare(string shareName, CancellationToken cancellationToken)
    {
        var res = await configAdapter.DeleteSambaShareAsync(shareName, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Samba/Sessions")]
    public async Task<IResult> GetSambaSessions(CancellationToken cancellationToken)
    {
        var sessions = await configAdapter.GetSambaSessionsAsync(cancellationToken);
        return Ok(sessions);
    }

    [HttpGet("Config/Samba/Users")]
    public async Task<IResult> ListSambaUsers(CancellationToken cancellationToken)
    {
        var users = await configAdapter.ListSambaUsersAsync(cancellationToken);
        return Ok(users);
    }

    [HttpPost("Config/Samba/Users")]
    public async Task<IResult> CreateSambaUser([FromBody] CreateSambaUserRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.CreateSambaUserAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPut("Config/Samba/Users/Password")]
    public async Task<IResult> UpdateSambaUserPassword([FromBody] UpdateSambaUserPasswordRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateSambaUserPasswordAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpDelete("Config/Samba/Users/{username}")]
    public async Task<IResult> DeleteSambaUser(string username, CancellationToken cancellationToken)
    {
        var res = await configAdapter.DeleteSambaUserAsync(username, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpPost("Config/Samba/Install")]
    public async Task<IResult> InstallSambaOnHost(CancellationToken cancellationToken)
    {
        var res = await configAdapter.InstallSambaOnHostAsync(cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }

    [HttpGet("Config/Network")]
    public async Task<IResult> GetNetworkInterfaces(CancellationToken cancellationToken)
    {
        var nics = await configAdapter.GetNetworkInterfacesAsync(cancellationToken);
        return Ok(nics);
    }

    [HttpGet("Config/Dns")]
    public async Task<IResult> GetDnsConfig(CancellationToken cancellationToken)
    {
        var dns = await configAdapter.GetDnsConfigAsync(cancellationToken);
        return Ok(dns);
    }

    [HttpGet("Config/Firewall")]
    public async Task<IResult> GetFirewallStatus(CancellationToken cancellationToken)
    {
        var fw = await configAdapter.GetFirewallStatusAsync(cancellationToken);
        return Ok(fw);
    }

    [HttpPost("Config/Firewall/Rule")]
    public async Task<IResult> UpdateFirewallRule([FromBody] UpdateFirewallRuleRequest request, CancellationToken cancellationToken)
    {
        var res = await configAdapter.UpdateFirewallRuleAsync(request, cancellationToken);
        return res.Success ? Ok(res) : BadRequest(res);
    }
}
