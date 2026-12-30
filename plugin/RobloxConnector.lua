-- Roblox Studio plugin connector starter.
-- Configure the bridge URL in the plugin settings before enabling HTTP access.
-- This file intentionally does not execute arbitrary code from remote requests.
local HttpService = game:GetService("HttpService")
local toolbar = plugin:CreateToolbar("Roblox MCP")
local button = toolbar:CreateButton("Connect", "Pair with your Roblox MCP bridge", "")

local BRIDGE_URL = "" -- Set to your durable HTTPS bridge URL.
local PAIRING_TOKEN = "" -- Enter a short-lived pairing token; do not hardcode a long-lived secret.

local function notify(message)
    button:SetActive(false)
    print("[Roblox MCP] " .. message)
end

button.Click:Connect(function()
    if BRIDGE_URL == "" or PAIRING_TOKEN == "" then
        warn("[Roblox MCP] Configure BRIDGE_URL and PAIRING_TOKEN in plugin settings first.")
        return
    end
    local ok, response = pcall(function()
        return HttpService:RequestAsync({
            Url = BRIDGE_URL .. "/plugin/pair",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["Authorization"] = "Bearer " .. PAIRING_TOKEN
            },
            Body = HttpService:JSONEncode({ studio = "Roblox Studio", protocol = 1 })
        })
    end)
    if not ok or not response.Success then
        warn("[Roblox MCP] Pairing failed. Check Studio HTTP permissions and bridge URL.")
        return
    end
    notify("Pair request sent. Verify the bridge dashboard before accepting commands.")
end)
