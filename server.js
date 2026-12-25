require("dotenv").config();
const express = require("express");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const FormData = require("form-data");
const crypto = require("crypto");
const cors = require("cors");

const app = express();

app.use(cors({
    origin: "https://zestopia-frontend.vercel.app",
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: [
        "Content-Type",
        "x-camera-service-token"
    ]
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/camera", (req, res, next) => {
    const expectedToken = process.env.CAMERA_SERVICE_LOCAL_TOKEN;
    const providedToken = req.get("x-camera-service-token");

    if (!expectedToken) {
        return res.status(503).json({
            success: false,
            message: "Camera Service local authentication is not configured"
        });
    }

    if (
        typeof providedToken !== "string" ||
        Buffer.byteLength(providedToken) !== Buffer.byteLength(expectedToken) ||
        !crypto.timingSafeEqual(
            Buffer.from(providedToken),
            Buffer.from(expectedToken)
        )
    ) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized Camera Agent"
        });
    }

    next();
});

const PORT = Number(process.env.PORT) || 6100;
const redactSensitiveUrl = (value) =>
    String(value).replace(
        /\b(rtsp|https?):\/\/[^/@\s]+@/gi,
        "$1://[REDACTED]@"
    );

// CAMERA CONFIG

const defaultCameras = {
    camera_1: process.env.CAMERA_1_RTSP_URL || "",
};

const loadCameraDevices = () => {
    const configuredDevices = process.env.CAMERA_DEVICES;

    if (!configuredDevices) {
        return Object.fromEntries(
            Object.entries(defaultCameras).filter(([, source]) => source)
        );
    }

    let cameras;

    try {
        cameras = JSON.parse(configuredDevices);
    } catch {
        throw new Error(
            "CAMERA_DEVICES must be a JSON object mapping camera IDs to device names"
        );
    }

    if (
        !cameras ||
        typeof cameras !== "object" ||
        Array.isArray(cameras) ||
        Object.keys(cameras).length === 0
    ) {
        throw new Error(
            "CAMERA_DEVICES must contain at least one camera mapping"
        );
    }

    for (const [cameraId, source] of Object.entries(cameras)) {
        if (
            !/^camera_\d+$/.test(cameraId) ||
            typeof source !== "string" ||
            !source.trim()
        ) {
            throw new Error(
                "Each CAMERA_DEVICES entry must map camera_N to an RTSP/HTTP source"
            );
        }
    }

    return cameras;
};

const CAMERAS = loadCameraDevices();
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE_PATH = process.env.FFPROBE_PATH || "ffprobe";
const RECORDING_DIR = path.join(__dirname, "recordings");

if (!fs.existsSync(RECORDING_DIR)) {
    fs.mkdirSync(RECORDING_DIR, { recursive: true });
}

// let ffmpegProcess = null;
// let currentRecording = null;

const activeRecordings = {};
// Keep recording/upload state so a failed upload can be retried.
// These maps remain in memory while the camera service is running.
const pendingSessionUploads = new Map();
const completedSessionUploads = new Map();

async function validateRecordingWithFFprobe(outputPath) {
    return new Promise((resolve, reject) => {
        const probe = spawn(FFPROBE_PATH, [
            "-v", "error",
            "-show_entries", "format=duration:stream=codec_type,width,height,duration,codec_name",
            "-of", "json",
            outputPath
        ], { windowsHide: true });

        let stdout = "";
        let stderr = "";
        let settled = false;

        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (error) return reject(error);
            resolve(result);
        };

        const timeout = setTimeout(() => {
            try { probe.kill(); } catch (error) { console.error(error); }
            finish(new Error("FFprobe validation timed out after 20 seconds"));
        }, 20000);

        probe.stdout.on("data", chunk => {
            stdout += chunk.toString();
        });

        probe.stderr.on("data", chunk => {
            stderr = (stderr + chunk.toString()).slice(-5000);
        });

        probe.once("error", error => {
            finish(new Error(
                "Unable to start FFprobe. Check FFPROBE_PATH: " + error.message
            ));
        });

        probe.once("close", code => {
            if (code !== 0) {
                return finish(new Error(
                    "FFprobe failed: " + (stderr || "Unknown probe error")
                ));
            }

            try {
                const info = JSON.parse(stdout);
                const videoStream = (info.streams || []).find(
                    stream => stream.codec_type === "video"
                );

                if (!videoStream) {
                    throw new Error("No valid video stream found in recording");
                }

                let duration = Number(info.format?.duration);
                if (!Number.isFinite(duration) || duration <= 0) {
                    duration = Number(videoStream.duration);
                }

                if (!Number.isFinite(duration) || duration <= 0) {
                    throw new Error("Video duration is missing or invalid");
                }

                const width = Number(videoStream.width);
                const height = Number(videoStream.height);

                if (!Number.isFinite(width) || width <= 0 ||
                    !Number.isFinite(height) || height <= 0) {
                    throw new Error("Video resolution is missing or invalid");
                }

                finish(null, {
                    duration,
                    width,
                    height,
                    codec: videoStream.codec_name || null
                });
            } catch (error) {
                finish(error);
            }
        });
    });
}

async function uploadCompletedRecording(recording) {
    if (!fs.existsSync(recording.outputPath)) {
        throw new Error(
            `Recording file not found: ${recording.outputPath}`
        );
    }
    const recordingStats = fs.statSync(recording.outputPath);

    if (!recordingStats.isFile() || recordingStats.size === 0) {
        throw new Error(
            "Recording file is empty or invalid: " + recording.outputPath
        );
    }

    console.log("Validated recording file size:", recordingStats.size);
    const videoInfo = await validateRecordingWithFFprobe(recording.outputPath);
    console.log("FFprobe validation successful:", videoInfo);

    if (!process.env.BACKEND_API_URL) {
        throw new Error("BACKEND_API_URL is not configured");
    }

    if (!process.env.CAMERA_SERVICE_SECRET) {
        throw new Error("CAMERA_SERVICE_SECRET is not configured");
    }

    const form = new FormData();

    form.append(
        "video",
        fs.createReadStream(recording.outputPath),
        path.basename(recording.outputPath)
    );

    form.append(
        "session_id",
        String(recording.sessionId)
    );

    form.append(
        "camera_id",
        String(recording.databaseCameraId)
    );

    const backendUrl =
        `${process.env.BACKEND_API_URL.replace(/\/+$/, "")}/video-recordings/internal-upload`;

    console.log("========== AUTO UPLOAD DEBUG ==========");
    console.log("Backend URL:", backendUrl);
    console.log("Session ID:", recording.sessionId);
    console.log("Service Camera ID:", recording.cameraId);
    console.log("Database Camera ID:", recording.databaseCameraId);
    console.log("File Path:", recording.outputPath);
    console.log(
        "File Exists:",
        fs.existsSync(recording.outputPath)
    );
    console.log(
        "File Size:",
        fs.existsSync(recording.outputPath)
            ? fs.statSync(recording.outputPath).size
            : 0
    );
    console.log(
        "Camera Service Secret Present:",
        Boolean(process.env.CAMERA_SERVICE_SECRET)
    );

    const response = await axios.post(
        backendUrl,
        form,
        {
            headers: {
                ...form.getHeaders(),
                "x-camera-service-secret":
                    process.env.CAMERA_SERVICE_SECRET
            },
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            timeout: 0
        }
    );

    if (!response.data?.success) {
        throw new Error(
            response.data?.message ||
            "Backend did not confirm video upload"
        );
    }

    console.log(
        "Recording uploaded successfully:",
        response.data
    );

    return response.data;
}


async function uploadCapturedPhoto({
    outputPath,
    sessionId,
    databaseCameraId
}) {
    if (!fs.existsSync(outputPath)) {
        throw new Error(`Photo file not found: ${outputPath}`);
    }

    if (!process.env.BACKEND_API_URL) {
        throw new Error("BACKEND_API_URL is not configured");
    }

    if (!process.env.CAMERA_SERVICE_SECRET) {
        throw new Error("CAMERA_SERVICE_SECRET is not configured");
    }

    const form = new FormData();

    form.append(
        "photo",
        fs.createReadStream(outputPath),
        path.basename(outputPath)
    );

    form.append("session_id", String(sessionId));
    form.append("camera_id", String(databaseCameraId));

    const backendUrl =
        `${process.env.BACKEND_API_URL.replace(/\/+$/, "")}/game-session-photos/internal-upload`;

    console.log("========== PHOTO AUTO UPLOAD ==========");
    console.log("Backend URL:", backendUrl);
    console.log("Session ID:", sessionId);
    console.log("Database Camera ID:", databaseCameraId);
    console.log("Photo Path:", outputPath);
    console.log("Photo Size:", fs.statSync(outputPath).size);

    const response = await axios.post(backendUrl, form, {
        headers: {
            ...form.getHeaders(),
            "x-camera-service-secret":
                process.env.CAMERA_SERVICE_SECRET
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: 0
    });

    if (!response.data?.success) {
        throw new Error(
            response.data?.message || "Backend did not confirm photo upload"
        );
    }

    console.log("Photo uploaded successfully:", response.data);

    return response.data;
}


// HOME

app.get("/", (req, res) => {
    res.json({
        success: true,
        message: "GameZone Camera Service is running"
    });
});

// CAMERA STATUS

// app.get("/camera/status", (req, res) => {

//     const cameraId = req.query.cameraId || "camera_1";

//     const cameraName = CAMERAS[cameraId];

//     const recording = activeRecordings[cameraId];

//     res.json({
//         success: true,
//         cameraId,
//         camera: cameraName || null,
//         connected: !!cameraName,
//         recording: !!recording,
//         recordingFile: recording?.outputPath || null,
//         sessionId: recording?.sessionId || null
//     });
// });

// START RECORDING

app.post("/camera/start", (req, res) => {
    const {
        sessionId,
        playerName,
        gameName,
        cameraId = "camera_1",
        databaseCameraId,
    } = req.body;

    console.log("========== CAMERA START DEBUG ==========");
    console.log("Request body:", req.body);
    console.log("Service Camera ID:", cameraId);
    console.log("Database Camera ID received:", databaseCameraId);
    console.log("Session ID:", sessionId);

    console.log("CAMERA START BODY:", req.body);
    console.log("START databaseCameraId:", databaseCameraId);

    if (!sessionId || !playerName || !gameName) {
        return res.status(400).json({
            success: false,
            message: "sessionId, playerName and gameName are required",
        });
    }

    const dbCameraId = Number(databaseCameraId);

    if (
        !Number.isSafeInteger(dbCameraId) ||
        dbCameraId <= 0
    ) {
        console.error(
            "INVALID DATABASE CAMERA ID:",
            databaseCameraId
        );

        return res.status(400).json({
            success: false,
            message: "Valid databaseCameraId is required",
        });
    }

    console.log("Validated Database Camera ID:", dbCameraId);

    if (activeRecordings[cameraId]) {
        return res.status(409).json({
            success: false,
            message: `${cameraId} is already recording`,
        });
    }

    const cameraName = CAMERAS[cameraId];

    if (!cameraName) {
        return res.status(400).json({
            success: false,
            message: `Camera ${cameraId} is not configured`,
        });
    }

    const now = new Date();
    const date = now.toISOString().split("T")[0];
    const time = now.toTimeString().split(" ")[0].replace(/:/g, "-");

    const safeGameName = gameName
        .replace(/[^a-zA-Z0-9_\- ]/g, "")
        .trim()
        .replace(/\s+/g, "-");

    const safePlayerName = playerName
        .replace(/[^a-zA-Z0-9_\- ]/g, "")
        .trim()
        .replace(/\s+/g, "-");

    const sessionFolderName =
        `session_${sessionId}_${safePlayerName}_${time}`;

    const sessionFolder = path.join(
        RECORDING_DIR,
        date,
        safeGameName,
        sessionFolderName
    );

    let ffmpegProcess;
    let startupComplete = false;
    let stderrBuffer = "";

    const cleanupRecording = () => {
        if (activeRecordings[cameraId]?.process === ffmpegProcess) {
            delete activeRecordings[cameraId];
        }
    };

    const outputPath = path.join(
        sessionFolder,
        `${cameraId}.mp4`
    );

    try {
        fs.mkdirSync(sessionFolder, { recursive: true });

        console.log("Starting camera recording:", {
            cameraId,
            sessionId,
            playerName,
            gameName,
            outputPath,
        });

        const ffmpegInputArgs =
            cameraName.toLowerCase().startsWith("rtsp://")
                ? [
                    "-rtsp_transport", "tcp",
                    "-stimeout", "15000000",
                    "-i", cameraName,
                ]
                : [
                    "-f", "dshow",
                    "-i", `video=${cameraName}`,
                ];

        ffmpegProcess = spawn(
            FFMPEG_PATH,
            [
                ...ffmpegInputArgs,
                "-an",
                "-c:v", "libx264",
                "-pix_fmt", "yuv420p",
                "-y",
                outputPath,
            ],
            { windowsHide: true }
        );

        const recording = {
            cameraId,
            databaseCameraId: dbCameraId,
            sessionId: Number(sessionId),
            playerName,
            gameName,
            date,
            time,
            outputPath,
            process: ffmpegProcess,
            processClosed: false,
            exitCode: null,
        };

        console.log("========== STORED RECORDING DEBUG ==========");
        console.log("Service Camera ID:", recording.cameraId);
        console.log("Database Camera ID:", recording.databaseCameraId);
        console.log("Session ID:", recording.sessionId);
        console.log("Output Path:", recording.outputPath);

        activeRecordings[cameraId] = recording;
    cameraHealth[cameraId] = "RECORDING";
    cameraRetryCounts[cameraId] = 0;


        console.log("ACTIVE RECORDINGS AFTER START:", Object.keys(activeRecordings));
        console.log("STORED SESSION:", recording.sessionId);

        const startupTimer = setTimeout(() => {
            if (startupComplete) return;

            startupComplete = true;
            cleanupRecording();

            console.error(
                `Camera ${cameraId} did not produce a video frame in time.`
            );

            if (ffmpegProcess && ffmpegProcess.exitCode === null) {
                ffmpegProcess.kill("SIGTERM");
            }

            if (!res.headersSent) {
                res.status(504).json({
                    success: false,
                    // message: `${cameraName} did not start recording within 15 seconds.`,
                    message: "Camera could not be started. Please check the camera connection."

                });
            }
        }, 15000);

        const failStartup = (message) => {
            if (startupComplete) return;

            startupComplete = true;
            clearTimeout(startupTimer);
            cleanupRecording();

            console.error(
                `Camera startup failed (${cameraId}):`,
                redactSensitiveUrl(message)
            );

            if (ffmpegProcess && ffmpegProcess.exitCode === null) {
                ffmpegProcess.kill("SIGTERM");
            }

            //send only a clean message to GameZone UI
            if (!res.headersSent) {
                console.log(
                    `Failed to start ${cameraId}: ${redactSensitiveUrl(message)}`
                );
                res.status(500).json({
                    success: false,
                    message: "Camera unavailable. Please check the camera connection."

                });
            }
        };

        ffmpegProcess.stderr.on("data", (chunk) => {
            stderrBuffer = (stderrBuffer + chunk.toString()).slice(-12000);

            // Confirm FFmpeg has processed at least one video frame.
            if (
                !startupComplete &&
                /frame=\s*[1-9]\d*/.test(stderrBuffer)
            ) {
                startupComplete = true;
                clearTimeout(startupTimer);

                console.log(
                    `Recording verified for ${cameraId}`
                );

                if (!res.headersSent) {
                    res.status(200).json({
                        success: true,
                        message: "Recording started and first frame received",
                        recording: {
                            cameraId,
                            sessionId,
                            playerName,
                            gameName,
                            date,
                            time,
                            outputPath,
                        },
                    });
                }
            }
        });

        ffmpegProcess.on("error", (error) => {
            failStartup(error.message);

            console.error(
                `FFmpeg process error for ${cameraId}:`,
                error
            );

            cleanupRecording();
        });


        ffmpegProcess.on("close", (code) => {
            clearTimeout(startupTimer);

            // Record that FFmpeg has completely closed.
            recording.processClosed = true;
            recording.exitCode = code;

            if (!startupComplete) {
                console.error(
                    `FFmpeg exited before recording started for ${cameraId}. Code: ${code}`
                );

                failStartup(
                    "Camera recording stopped unexpectedly. Please check the camera connection."
                );
            } else if (code !== 0) {
                console.error(
                    `Recording stopped unexpectedly for ${cameraId}; code: ${code}`
                );
            }

            // Do not remove a successfully started recording here.
            // /camera/stop-session must retain access to its file
            // so it can finalize and upload the recording.
        });


    } catch (error) {
        if (ffmpegProcess && ffmpegProcess.exitCode === null) {
            ffmpegProcess.kill("SIGTERM");
        }

        cleanupRecording();

        console.error("Camera start route error:", error);

        if (!res.headersSent) {
            return res.status(500).json({
                success: false,
                message: error.message || "Could not start camera recording",
            });
        }
    }
});


app.get("/camera/status", (req, res) => {
    const { sessionId } = req.query;

    const recordings = Object.values(activeRecordings)
        .filter((recording) => {
            if (!sessionId) {
                return true;
            }

            return String(recording.sessionId) === String(sessionId);
        })
        .map((recording) => ({
            cameraId: recording.cameraId,
            sessionId: recording.sessionId,
            playerName: recording.playerName,
            gameName: recording.gameName,
            outputPath: recording.outputPath,
        }));

    res.json({
        success: true,
        recordings,
    });
});

// STOP RECORDING
app.post("/camera/stop", (req, res) => {
    const { cameraId = "camera_1" } = req.body || {};

    const recording = activeRecordings[cameraId];

    if (!recording) {
        return res.status(400).json({
            success: false,
            message: `${cameraId} is not recording`
        });
    }

    const ffmpegProcess = recording.process;

    if (
        ffmpegProcess &&
        ffmpegProcess.stdin &&
        !ffmpegProcess.stdin.destroyed
    ) {
        // IMPORTANT: send "q" to FFmpeg for a proper MP4 finalization
        ffmpegProcess.stdin.write("q");

        console.log(
            `Stopping ${cameraId} for session ${recording.sessionId}`
        );
    } else {
        delete activeRecordings[cameraId];

        return res.status(500).json({
            success: false,
            message: `FFmpeg process unavailable for ${cameraId}`
        });
    }

    res.json({
        success: true,
        message: "Recording stop requested",
        cameraId,
        sessionId: recording.sessionId,
        outputPath: recording.outputPath
    });
});

// =====================================================
// CAPTURE SINGLE PHOTO
// =====================================================

app.post("/camera/capture-photo", async (req, res) => {
    try {
        const { sessionId, cameraId, databaseCameraId } = req.body || {};

        if (!sessionId || !cameraId || !databaseCameraId) {
            return res.status(400).json({
                success: false,
                message: "sessionId, cameraId and databaseCameraId are required"
            });
        }

        console.log("========== CAPTURE PHOTO ==========");
        console.log("Session ID:", sessionId);
        console.log("Camera ID:", cameraId);
        console.log("Database Camera ID:", databaseCameraId);

        const physicalCameraName =
            CAMERAS[cameraId];

        if (!physicalCameraName) {
            return res.status(400).json({
                success: false,
                message:
                    `Camera ${cameraId} is not configured in camera service`,
            });
        }

        // -----------------------------------------------
        // PHOTO DIRECTORY
        // -----------------------------------------------

        const sessionDir = path.join(
            RECORDING_DIR,
            `session_${sessionId}`,
            "photos"
        );

        if (!fs.existsSync(sessionDir)) {
            fs.mkdirSync(sessionDir, {
                recursive: true,
            });
        }

        const fileName =
            `photo_${Date.now()}.jpg`;

        const outputPath =
            path.join(
                sessionDir,
                fileName
            );

        console.log(
            "=========================================="
        );
        console.log(
            "CAPTURING PHOTO"
        );
        console.log(
            "Session ID:",
            sessionId
        );
        console.log(
            "Camera ID:",
            cameraId
        );
        console.log(
            "Database Camera ID:",
            databaseCameraId
        );
        console.log(
            "Physical Camera:",
            redactSensitiveUrl(physicalCameraName)
        );
        console.log(
            "Output:",
            outputPath
        );
        console.log(
            "=========================================="
        );

        // -----------------------------------------------
        // FFmpeg STILL CAPTURE
        // -----------------------------------------------

        const ffmpegInputArgs =
            physicalCameraName.toLowerCase().startsWith("rtsp://")
                ? [
                    "-rtsp_transport", "tcp",
                    "-stimeout", "15000000",
                    "-i", physicalCameraName,
                ]
                : [
                    "-f",
                    "dshow",
                    "-i",
                    `video=${physicalCameraName}`,
                ];

        const ffmpegArgs = [
            ...ffmpegInputArgs,
            "-frames:v",
            "1",
            "-q:v",
            "2",
            "-y",
            outputPath,
        ];

        console.log(
            "PHOTO FFMPEG COMMAND:",
            FFMPEG_PATH,
            redactSensitiveUrl(ffmpegArgs.join(" "))
        );

        const photoProcess = spawn(
            FFMPEG_PATH,
            ffmpegArgs,
            {
                windowsHide: true,
            }
        );

        let stderr = "";

        photoProcess.stderr.on(
            "data",
            (data) => {
                stderr += data.toString();
            }
        );

        photoProcess.on(
            "error",
            (error) => {
                console.error(
                    "PHOTO FFMPEG PROCESS ERROR:",
                    error
                );
            }
        );

        photoProcess.on(
            "close",
            async (code) => {
                // ---------------------------------------
                // FAILED
                // ---------------------------------------

                if (
                    code !== 0 ||
                    !fs.existsSync(outputPath)
                ) {
                    console.error(
                        "PHOTO CAPTURE FAILED"
                    );

                    console.error(
                        "FFmpeg exit code:",
                        code
                    );

                    return res.status(500).json({
                        success: false,
                        message:
                            "Failed to capture photo",
                        error:
                            redactSensitiveUrl(stderr) ||
                            "FFmpeg could not capture the photo",
                    });
                }

                // ---------------------------------------
                // SUCCESS: CAPTURE AND UPLOAD PHOTO
                // ---------------------------------------
                try {
                    const stats =
                        fs.statSync(outputPath);

                    if (stats.size === 0) {
                        throw new Error("Captured photo file is empty");
                    }

                    console.log(
                        "PHOTO CAPTURED SUCCESSFULLY, size:",
                        outputPath,
                        "Size:",
                        stats.size,
                        "bytes"
                    );
                    console.log(
                        "Uploading captured photo to backend..."
                    );

                    const uploadResult =
                        await uploadCapturedPhoto({
                            outputPath,
                            sessionId,
                            databaseCameraId
                        });

                    return res.json({
                        success: true,
                        message:
                            "Photo captured and uploaded successfully",
                        data: {
                            sessionId:
                                Number(sessionId),
                            cameraId,
                            databaseCameraId:
                                Number(databaseCameraId),
                            fileName,
                            filePath:
                                outputPath,
                            fileSize:
                                stats.size,
                            upload: uploadResult.data
                        },

                    });
                }
                catch (uploadError) {
                    console.error(
                        "PHOTO UPLOAD ERROR:",
                        uploadError.message
                    );

                    console.error(
                        "Backend Response:",
                        uploadError.response?.data
                    );

                    return res.status(500).json({
                        success: false,
                        message:
                            "Photo captured but failed to upload",
                        fileName,
                        filePath: outputPath,
                        error:
                            uploadError.message ||
                            "Failed to upload photo",
                    });

                }
            }
        );

    } catch (error) {
        console.error(
            "CAPTURE PHOTO ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                error.message ||
                "Failed to capture photo",
        });
    }
});

app.post("/camera/stop-session", async (req, res) => {
    const { sessionId } = req.body || {};

    if (!sessionId) {
        return res.status(400).json({
            success: false,
            message: "sessionId is required"
        });
    }

    const sessionKey = String(sessionId);

    try {
        // 1. Find cameras currently recording for this session.
        const active = Object.values(activeRecordings).filter(
            recording =>
                String(recording.sessionId) === sessionKey
        );

        // 2. If already uploaded successfully, return the saved result.
        if (
            active.length === 0 &&
            completedSessionUploads.has(sessionKey)
        ) {
            return res.status(200).json({
                success: true,
                message: "Session recordings were already uploaded successfully",
                sessionId,
                stoppedCameras: [],
                uploadResults: completedSessionUploads.get(sessionKey)
            });
        }

        // 3. Add active recordings to the retry queue.
        if (!pendingSessionUploads.has(sessionKey)) {
            pendingSessionUploads.set(sessionKey, new Map());
        }

        const pending = pendingSessionUploads.get(sessionKey);

        for (const recording of active) {
            pending.set(recording.cameraId, {
                recording,
                success: false,
                result: null,
                message: ""
            });
        }

        // 4. Stop and finalize every active FFmpeg process.
        const stoppedCameras = [];
        const stopOutcomes = await Promise.all(
            active.map(recording =>
                new Promise(resolve => {
                    const ffmpegProcess = recording.process;

                    if (!ffmpegProcess) {
                        return resolve({
                            success: false,
                            cameraId: recording.cameraId,
                            message: "FFmpeg process unavailable"
                        });
                    }

                    if (recording.processClosed) {
                        delete activeRecordings[recording.cameraId];
                        stoppedCameras.push(recording.cameraId);
                        return resolve({
                            success: true,
                            cameraId: recording.cameraId
                        });
                    }

                    let finished = false;
                    let interruptTimer;
                    let forceTimer;

                    const finish = (error, code = null) => {
                        if (finished) return;
                        finished = true;
                        clearTimeout(interruptTimer);
                        clearTimeout(forceTimer);

                        if (error) {
                            console.error(
                                "Could not confirm FFmpeg stop for " + recording.cameraId + ":",
                                error.message
                            );
                            return resolve({
                                success: false,
                                cameraId: recording.cameraId,
                                message: error.message
                            });
                        }

                        recording.processClosed = true;
                        recording.exitCode = code;
                        delete activeRecordings[recording.cameraId];
                        stoppedCameras.push(recording.cameraId);

                        resolve({
                            success: true,
                            cameraId: recording.cameraId,
                            exitCode: code
                        });
                    };

                    ffmpegProcess.once("close", code => {
                        console.log(
                            "FFmpeg closed for " + recording.cameraId + ", code: " + code
                        );

                        // Late FFmpeg close event state recovery
                        recording.processClosed = true;
                        recording.exitCode = code;
                        delete activeRecordings[recording.cameraId];

                        if (!stoppedCameras.includes(recording.cameraId)) {
                            stoppedCameras.push(recording.cameraId);
                        }

                        finish(null, code);
                    });

                    ffmpegProcess.once("error", error => finish(error));

                    try {
                        if (ffmpegProcess.stdin && !ffmpegProcess.stdin.destroyed) {
                            ffmpegProcess.stdin.write("q");
                        } else {
                            console.warn(
                                "FFmpeg stdin unavailable; sending SIGINT to " + recording.cameraId
                            );
                            ffmpegProcess.kill("SIGINT");
                        }
                    } catch (error) {
                        console.warn(
                            "Could not send graceful stop to " + recording.cameraId + ":",
                            error.message
                        );
                        try {
                            ffmpegProcess.kill("SIGINT");
                        } catch (killError) {
                            console.error(killError);
                        }
                    }

                    interruptTimer = setTimeout(() => {
                        if (!finished) {
                            console.warn(
                                "Sending SIGINT to " + recording.cameraId
                            );
                            try {
                                ffmpegProcess.kill("SIGINT");
                            } catch (error) {
                                console.error(error);
                            }
                        }
                    }, 5000);

                    forceTimer = setTimeout(() => {
                        if (!finished) {
                            try {
                                ffmpegProcess.kill("SIGKILL");
                            } catch (error) {
                                console.error(error);
                            }
                            finish(new Error(
                                "FFmpeg did not close within 15 seconds"
                            ));
                        }
                    }, 15000);
                })
            )
        );

        const failedStops = stopOutcomes.filter(item => !item.success);
        if (failedStops.length > 0) {
            console.error(
                "Some cameras did not stop cleanly:",
                failedStops
            );
        }

        // 5. Upload pending recordings. Successful uploads are retained
        // in the map, so retries do not upload them a second time.
        const uploadResults = [];

        for (const [cameraId, item] of pending.entries()) {
            if (!item.recording.processClosed) {
                item.success = false;
                item.message = "FFmpeg process is not confirmed stopped; upload skipped";
            } else if (!item.success && !item.uploaded) {
                try {
                    console.log(
                        `Uploading recording for ${cameraId}...`
                    );

                    const result = await uploadCompletedRecording(
                        item.recording
                    );

                    item.success = true;
                    item.result = result;
                    item.message = "";

                    console.log(
                        `Upload successful for ${cameraId}`
                    );
                } catch (uploadError) {
                    item.success = false;
                    item.message = uploadError.message;

                    console.error(
                        `Upload failed for ${cameraId}:`,
                        uploadError.message
                    );
                }
            }

            uploadResults.push({
                cameraId,
                success: item.success,
                data: item.result,
                message: item.message
            });
        }

        const allSuccessful =
            uploadResults.length > 0 &&
            uploadResults.every(item => item.success);

        if (allSuccessful) {
            completedSessionUploads.set(
                sessionKey,
                uploadResults
            );
        }

        return res.status(allSuccessful ? 200 : 502).json({
            success: allSuccessful,
            message: allSuccessful
                ? "Recordings stopped and uploaded successfully"
                : "Recording stopped, but one or more uploads failed. Retry to upload failed recordings.",
            sessionId,
            stoppedCameras,
            uploadResults
        });

    } catch (error) {
        console.error("STOP SESSION ERROR:", error);

        return res.status(500).json({
            success: false,
            message: error.message ||
                "Failed to stop camera recordings"
        });
    }
});
app.get("/camera/health", (req, res) => {
    const cameras = Object.keys(CAMERAS).map((cameraId) => ({
        cameraId,
        status: cameraHealth[cameraId] || "DISCONNECTED",
        retryCount: cameraRetryCounts[cameraId] || 0,
        recording: Boolean(activeRecordings[cameraId])
    }));

    res.json({ success: true, cameras });
});

// START SERVER

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Camera Service running on port ${PORT}`);
});



