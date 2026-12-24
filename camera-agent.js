
require("dotenv").config({ path: ".env.agent" });

const WebSocket = require("ws");
const axios = require("axios");

const {
    AGENT_DEVICE_UUID,
    AGENT_DEVICE_TOKEN,
    AGENT_SERVER_URL,
    CAMERA_SERVICE_URL,
    CAMERA_SERVICE_LOCAL_TOKEN
} = process.env;

if (!AGENT_DEVICE_UUID || !AGENT_DEVICE_TOKEN ||
    !AGENT_SERVER_URL || !CAMERA_SERVICE_URL ||
    !CAMERA_SERVICE_LOCAL_TOKEN) {
    console.error("Camera Agent configuration is incomplete.");
    process.exit(1);
}

let agentServerUrl;
let cameraServiceUrl;

try {
    agentServerUrl = new URL(AGENT_SERVER_URL);
    cameraServiceUrl = new URL(CAMERA_SERVICE_URL);
} catch {
    console.error("Camera Agent URL configuration is invalid.");
    process.exit(1);
}

if (
    agentServerUrl.protocol !== "wss:" &&
    !(agentServerUrl.protocol === "ws:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(agentServerUrl.hostname))
) {
    console.error("AGENT_SERVER_URL must use secure WebSockets (wss://).");
    process.exit(1);
}

if (
    !["http:", "https:"].includes(cameraServiceUrl.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(cameraServiceUrl.hostname)
) {
    console.error("CAMERA_SERVICE_URL must point to the local Camera Service.");
    process.exit(1);
}

let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let authenticated = false;
let reconnectDelay = 3000;

const allowedCommands = {
    start_recording: "/camera/start",
    capture_photo: "/camera/capture-photo",
    stop_session: "/camera/stop-session"
};
const CAMERA_SERVICE_BASE_URL = CAMERA_SERVICE_URL.replace(/\/+$/, "");

function sendMessage(message) {
    if (ws && ws.readyState === WebSocket.OPEN && authenticated) {
        ws.send(JSON.stringify(message));
        return true;
    }
    return false;
}

function startHeartbeat() {
    clearInterval(heartbeatTimer);

    heartbeatTimer = setInterval(() => {
        sendMessage({
            type: "heartbeat"
        });
    }, 30000);
}

async function executeCommand(message) {
    const { requestId, command, payload } = message;

    if (!requestId) {
        return;
    }

    if (!allowedCommands[command]) {
        sendMessage({
            type: "command_result",
            requestId,
            command,
            success: false,
            error: "Unsupported camera command"
        });
        return;
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        sendMessage({
            type: "command_result",
            requestId,
            command,
            success: false,
            error: "Invalid command payload"
        });
        return;
    }

    try {
        console.log("Executing command:", command);

        const response = await axios.post(
            `${CAMERA_SERVICE_BASE_URL}${allowedCommands[command]}`,
            payload,
            {
                timeout: 600000,
                headers: {
                    "x-camera-service-token": CAMERA_SERVICE_LOCAL_TOKEN
                }
            }
        );

        sendMessage({
            type: "command_result",
            requestId,
            command,
            success: true,
            statusCode: response.status,
            data: response.data
        });

        console.log("Command completed:", command);

    } catch (error) {
        const result = {
            type: "command_result",
            requestId,
            command,
            success: false,
            statusCode: error.response?.status || 500,
            error: error.response?.data?.message ||
                error.message ||
                "Camera command failed"
        };

        sendMessage(result);

        console.error("Command failed:", command, result.error);
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;

    authenticated = false;
    clearInterval(heartbeatTimer);

    console.log(`Reconnecting in ${reconnectDelay / 1000} seconds...`);

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectAgent();
    }, reconnectDelay);

    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

function connectAgent() {
    console.log("Connecting to GameZone backend...");

    ws = new WebSocket(AGENT_SERVER_URL);

    ws.on("open", () => {
        console.log("WebSocket connected. Authenticating...");

        ws.send(JSON.stringify({
            type: "authenticate",
            deviceUuid: AGENT_DEVICE_UUID,
            deviceToken: AGENT_DEVICE_TOKEN
        }));
    });

    ws.on("message", async (rawMessage) => {
        let message;

        try {
            message = JSON.parse(rawMessage.toString());
        } catch {
            console.error("Invalid message received.");
            return;
        }

        if (message.type === "authenticated" && message.success) {
            authenticated = true;
            reconnectDelay = 3000;

            console.log("Camera Agent authenticated successfully.");
            console.log("Agent ID:", message.agentId);

            startHeartbeat();
            return;
        }

        if (message.type === "heartbeat_ack") {
            return;
        }

        if (message.type === "command" && authenticated) {
            await executeCommand(message);
        }
    });

    ws.on("close", (code, reason) => {
        console.log("Backend connection closed:", {
            code,
            reason: reason.toString()
        });
        scheduleReconnect();
    });

    ws.on("error", (error) => {
        console.error("WebSocket error:", error.message);
    });
}

console.log("Starting Zestopia Camera Agent...");
connectAgent();
