const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { execSync } = require("child_process");
const { v4: uuidv4 } = require("uuid");

const app = express();
const PORT = 3847;

const FAL_KEY = "9f745562-fbd8-4155-b59a-6a7de03c8638:ae2b152d4150ee82c31795bf849a46fb";
const FAL_EDIT_URL = "https://fal.run/fal-ai/nano-banana-pro/edit";
const KLING_QUEUE_URL = "https://queue.fal.run/fal-ai/kling-video/v2.1/pro/image-to-video";
const OPENROUTER_URL = "https://fal.run/openrouter/router";
const CLAUDE_MODEL = "anthropic/claude-3.5-sonnet";

// Storage
const uploadsDir = path.join(__dirname, "uploads");
const framesDir = path.join(__dirname, "frames");
const videosDir = path.join(__dirname, "videos");
fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(framesDir, { recursive: true });
fs.mkdirSync(videosDir, { recursive: true });

const upload = multer({
  dest: uploadsDir,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Only images allowed"));
  },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(uploadsDir));
app.use("/frames", express.static(framesDir));
app.use("/videos", express.static(videosDir));

// Upload endpoint - returns a publicly accessible URL
app.post("/api/upload", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image uploaded" });
  const ext = path.extname(req.file.originalname) || ".png";
  const newName = `${uuidv4()}${ext}`;
  const newPath = path.join(uploadsDir, newName);
  fs.renameSync(req.file.path, newPath);
  res.json({ filename: newName, url: `/uploads/${newName}` });
});

// Upload image to fal.ai file storage for use as reference
async function uploadToFal(localPath) {
  const fileBuffer = fs.readFileSync(localPath);
  const ext = path.extname(localPath).slice(1) || "png";
  const mimeType = `image/${ext === "jpg" ? "jpeg" : ext}`;

  const resp = await fetch("https://fal.run/fal-ai/any/upload", {
    method: "PUT",
    headers: {
      Authorization: `Key ${FAL_KEY}`,
      "Content-Type": mimeType,
    },
    body: fileBuffer,
  });

  // Fallback: convert to data URI
  const base64 = fileBuffer.toString("base64");
  return `data:${mimeType};base64,${base64}`;
}

// Generate a single frame via fal.ai nano-banana-pro edit endpoint
async function generateFrame(imageUrls, prompt, seed, aspectRatio = "16:9") {
  const body = {
    prompt,
    image_urls: imageUrls,
    seed,
    num_images: 1,
    aspect_ratio: aspectRatio,
    resolution: "1K",
    output_format: "png",
    safety_tolerance: 5,
    limit_generations: true,
  };

  const resp = await fetch(FAL_EDIT_URL, {
    method: "POST",
    headers: {
      Authorization: `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`fal.ai error ${resp.status}: ${errText}`);
  }

  return resp.json();
}

// Use Claude to generate a character identity anchor + per-frame prompts
// This gives us semantic control over consistency
async function generateFramePrompts(userPrompt, frameCount) {
  const systemPrompt = `You are a storyboard prompt engineer for an AI image generation model. Your job is to write image generation prompts that maintain PERFECT character and style consistency across a sequence of frames.

RULES:
- Every prompt MUST start with the exact same character/subject description (the "identity anchor")
- The identity anchor describes physical appearance, clothing, art style, and color palette
- Only the ACTION, POSE, and CAMERA ANGLE should change between frames
- Changes between consecutive frames should be SMALL and incremental
- Never change the character's outfit, colors, proportions, or art style
- Use specific visual descriptors, not abstract instructions
- Keep prompts under 80 words each
- Do NOT include meta-instructions like "maintain consistency" — just describe what the image should look like`;

  const userMsg = `Scene description: "${userPrompt}"

Generate ${frameCount} image prompts for a storyboard sequence. Frame 1 should be very close to the reference image with minimal changes. Each subsequent frame should show small, incremental progression.

Return a JSON object with:
- "identity_anchor": A 20-30 word description of the character/subject's exact appearance, style, and colors that will prefix EVERY prompt
- "frames": An array of ${frameCount} objects, each with:
  - "action": A short (15-30 word) description of ONLY the pose, action, camera angle, and environment changes for this frame
  - "label": A 2-3 word label for this frame (e.g. "looking left", "walking forward")

Return ONLY valid JSON, no markdown fences.`;

  try {
    const resp = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Key ${FAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: userMsg,
        system_prompt: systemPrompt,
        model: CLAUDE_MODEL,
        temperature: 0.3,
        max_tokens: 2000,
      }),
    });

    if (!resp.ok) throw new Error(`OpenRouter error: ${resp.status}`);
    const data = await resp.json();
    const text = (data.output || data.result || "").trim();

    // Parse JSON from response (handle potential markdown fences)
    const jsonStr = text.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    const parsed = JSON.parse(jsonStr);

    if (parsed.identity_anchor && Array.isArray(parsed.frames)) {
      return parsed;
    }
    throw new Error("Invalid structure");
  } catch (err) {
    console.error("Claude frame prompt generation failed:", err.message);
    // Fallback: generate simple prompts locally
    return buildFallbackFramePrompts(userPrompt, frameCount);
  }
}

// Fallback if Claude is unavailable
function buildFallbackFramePrompts(userPrompt, frameCount) {
  const identity = userPrompt.split(",")[0].trim(); // Use first clause as anchor
  const frames = [];
  const actions = [
    "standing still, facing forward, neutral pose",
    "slight head turn to the right, same position",
    "body angled slightly right, subtle weight shift",
    "taking a small step forward, arms relaxed",
    "mid-stride, gentle forward movement",
    "pausing, looking slightly upward",
    "turning body to face a new direction",
    "reaching hand forward, curious expression",
    "stepping into the scene, wider framing",
    "final pose, looking toward camera",
  ];
  for (let i = 0; i < frameCount; i++) {
    frames.push({
      action: actions[Math.min(i, actions.length - 1)],
      label: `frame ${i + 1}`,
    });
  }
  return { identity_anchor: identity, frames };
}

// Download an image from URL and save locally
async function downloadImage(url, filename) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to download: ${resp.status}`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  const outPath = path.join(framesDir, filename);
  fs.writeFileSync(outPath, buffer);
  return `/frames/${filename}`;
}

// SSE endpoint for storyboard generation
app.post("/api/generate", async (req, res) => {
  const { imageFilename, prompt, frameCount = 10, aspectRatio = "16:9" } = req.body;

  if (!imageFilename || !prompt) {
    return res.status(400).json({ error: "imageFilename and prompt required" });
  }

  const imagePath = path.join(uploadsDir, imageFilename);
  if (!fs.existsSync(imagePath)) {
    return res.status(404).json({ error: "Uploaded image not found" });
  }

  // Set up SSE
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    // Convert uploaded image to data URI for fal.ai reference
    const fileBuffer = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).slice(1) || "png";
    const mimeType = `image/${ext === "jpg" ? "jpeg" : ext}`;
    const dataUri = `data:${mimeType};base64,${fileBuffer.toString("base64")}`;

    const sessionId = uuidv4().slice(0, 8);
    // SAME seed for ALL frames — prevents style/character drift
    const fixedSeed = Math.floor(Math.random() * 100000);

    // Frame 0 is the original uploaded image - copy it
    const frame0Name = `${sessionId}_frame_00.${ext}`;
    fs.copyFileSync(imagePath, path.join(framesDir, frame0Name));

    send({
      type: "frame",
      index: 0,
      total: frameCount,
      url: `/frames/${frame0Name}`,
      status: "Original image (Frame 1)",
    });

    // Step 1: Use Claude to generate identity-anchored per-frame prompts
    send({
      type: "progress",
      index: 0,
      total: frameCount,
      status: "Analyzing scene and generating frame prompts via AI...",
    });

    const promptData = await generateFramePrompts(prompt, frameCount - 1);
    const { identity_anchor, frames: frameDescriptions } = promptData;

    send({
      type: "progress",
      index: 0,
      total: frameCount,
      status: `Identity anchor: "${identity_anchor.substring(0, 60)}..."`,
    });

    // Step 2: Generate each frame using SAME seed + original image ONLY
    for (let i = 1; i < frameCount; i++) {
      const frameNum = String(i).padStart(2, "0");
      const fd = frameDescriptions[i - 1];

      send({
        type: "progress",
        index: i,
        total: frameCount,
        status: `Generating frame ${i + 1}/${frameCount}: ${fd.label}`,
      });

      // Compose the prompt: identity anchor + specific action
      // Short, descriptive, no meta-instructions
      const framePrompt = `${identity_anchor}. ${fd.action}`;

      try {
        // ALWAYS reference only the original image — prevents drift accumulation
        const result = await generateFrame([dataUri], framePrompt, fixedSeed, aspectRatio);

        if (result.images && result.images.length > 0) {
          const generatedUrl = result.images[0].url;
          const frameName = `${sessionId}_frame_${frameNum}.png`;
          const localUrl = await downloadImage(generatedUrl, frameName);

          send({
            type: "frame",
            index: i,
            total: frameCount,
            url: localUrl,
            seed: fixedSeed,
            status: `Frame ${i + 1} complete`,
            description: fd.label,
          });
        } else {
          send({
            type: "error",
            index: i,
            status: `Frame ${i + 1} returned no images`,
          });
        }
      } catch (err) {
        send({
          type: "error",
          index: i,
          status: `Frame ${i + 1} failed: ${err.message}`,
        });
      }
    }

    send({ type: "complete", total: frameCount, sessionId, seed: fixedSeed, identityAnchor: identity_anchor, frameDescriptions });
  } catch (err) {
    send({ type: "error", status: `Fatal error: ${err.message}` });
  }

  res.end();
});

// ═══════════════════════════════════════════════════════
// Scene Video Generation (Kling + Claude via OpenRouter)
// ═══════════════════════════════════════════════════════

// Generate cinematic video prompts via Claude (OpenRouter)
async function generateVideoPrompts(basePrompt, segmentCount) {
  const systemPrompt = `You are a cinematic video director. Given a scene description and the number of video segments needed, write a detailed motion/action prompt for each segment. Each segment represents a continuous 5-10 second video clip that will be generated from consecutive storyboard frames.

Your prompts should:
- Describe specific camera movements (pan, tilt, dolly, crane, tracking shot)
- Describe character/subject motion in detail
- Specify lighting transitions, atmosphere changes
- Ensure visual continuity between segments
- Be concise but vivid (2-3 sentences each)
- Focus on MOTION and CHANGE, not static descriptions

Respond with ONLY a JSON array of strings, one prompt per segment. No markdown, no explanation.`;

  const userPrompt = `Scene description: "${basePrompt}"
Number of video segments needed: ${segmentCount}

Each segment transitions between two consecutive storyboard frames. Write ${segmentCount} detailed cinematic motion prompts that together reconstruct this scene as a seamless video sequence.`;

  const resp = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      prompt: userPrompt,
      system_prompt: systemPrompt,
      temperature: 0.7,
      max_tokens: 2000,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenRouter error ${resp.status}: ${errText}`);
  }

  const result = await resp.json();
  const output = result.output || "";

  // Parse the JSON array from Claude's response
  try {
    // Handle potential markdown wrapping
    const cleaned = output.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
    const prompts = JSON.parse(cleaned);
    if (Array.isArray(prompts) && prompts.length > 0) {
      // Pad or trim to exact segment count
      while (prompts.length < segmentCount) prompts.push(prompts[prompts.length - 1]);
      return prompts.slice(0, segmentCount);
    }
  } catch (parseErr) {
    console.error("Failed to parse Claude prompts:", parseErr.message, "Raw:", output);
  }

  // Fallback: generate generic prompts
  return Array.from({ length: segmentCount }, (_, i) => {
    const progress = ((i + 1) / segmentCount) * 100;
    return `${basePrompt}. Cinematic sequence segment ${i + 1} of ${segmentCount}, smooth continuous motion, ${Math.round(progress)}% through the scene. Professional cinematography with subtle camera movement.`;
  });
}

// Submit a video generation job to Kling queue
async function submitKlingJob(imageUrl, tailImageUrl, prompt, duration = "5", aspectRatio = "16:9") {
  const body = {
    prompt,
    image_url: imageUrl,
    duration,
    aspect_ratio: aspectRatio,
    negative_prompt: "blur, distortion, low quality, text overlay, watermark",
    cfg_scale: 0.5,
  };

  // Add tail image for frame interpolation if provided
  if (tailImageUrl) {
    body.tail_image_url = tailImageUrl;
  }

  const resp = await fetch(KLING_QUEUE_URL, {
    method: "POST",
    headers: {
      Authorization: `Key ${FAL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Kling submit error ${resp.status}: ${errText}`);
  }

  return resp.json(); // { request_id, status, ... }
}

// Poll a Kling queue job until completion
async function pollKlingJob(requestId, maxAttempts = 120, intervalMs = 5000) {
  const statusUrl = `${KLING_QUEUE_URL}/requests/${requestId}/status`;
  const resultUrl = `${KLING_QUEUE_URL}/requests/${requestId}`;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise((r) => setTimeout(r, intervalMs));

    try {
      const statusResp = await fetch(statusUrl, {
        headers: { Authorization: `Key ${FAL_KEY}` },
      });

      if (!statusResp.ok) continue;

      const statusData = await statusResp.json();
      const status = statusData.status;

      if (status === "COMPLETED") {
        // Fetch the full result
        const resultResp = await fetch(resultUrl, {
          headers: { Authorization: `Key ${FAL_KEY}` },
        });
        if (!resultResp.ok) throw new Error(`Result fetch failed: ${resultResp.status}`);
        return resultResp.json();
      }

      if (status === "FAILED" || status === "CANCELLED") {
        throw new Error(`Kling job ${requestId} ${status}: ${statusData.error || "unknown error"}`);
      }

      // Still IN_QUEUE or IN_PROGRESS, continue polling
    } catch (err) {
      if (attempt === maxAttempts - 1) throw err;
    }
  }

  throw new Error(`Kling job ${requestId} timed out after ${maxAttempts * intervalMs / 1000}s`);
}

// Download video from URL and save locally
async function downloadVideo(url, filename) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to download video: ${resp.status}`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  const outPath = path.join(videosDir, filename);
  fs.writeFileSync(outPath, buffer);
  return `/videos/${filename}`;
}

// SSE endpoint for scene video generation
app.post("/api/generate-scene", async (req, res) => {
  const { frameUrls, prompt, duration = "5", aspectRatio = "16:9" } = req.body;

  if (!frameUrls || !Array.isArray(frameUrls) || frameUrls.length < 2 || !prompt) {
    return res.status(400).json({ error: "frameUrls (array of 2+) and prompt required" });
  }

  // Set up SSE
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);

  try {
    const segmentCount = frameUrls.length - 1;
    const sessionId = uuidv4().slice(0, 8);

    send({
      type: "scene-status",
      status: `Generating ${segmentCount} cinematic prompts via Claude...`,
      phase: "prompts",
    });

    // Step 1: Generate video prompts via Claude
    const videoPrompts = await generateVideoPrompts(prompt, segmentCount);

    send({
      type: "scene-prompts",
      prompts: videoPrompts,
      status: `${segmentCount} prompts ready. Submitting video jobs...`,
    });

    // Step 2: Convert frame URLs to data URIs for Kling
    const frameDataUris = [];
    for (const frameUrl of frameUrls) {
      const localPath = path.join(__dirname, frameUrl);
      if (fs.existsSync(localPath)) {
        const buf = fs.readFileSync(localPath);
        const ext = path.extname(localPath).slice(1) || "png";
        const mime = `image/${ext === "jpg" ? "jpeg" : ext}`;
        frameDataUris.push(`data:${mime};base64,${buf.toString("base64")}`);
      } else {
        // Already a full URL or data URI
        frameDataUris.push(frameUrl);
      }
    }

    // Step 3: Submit ALL Kling jobs simultaneously
    const jobSubmissions = [];
    for (let i = 0; i < segmentCount; i++) {
      const startFrame = frameDataUris[i];
      const endFrame = frameDataUris[i + 1];
      const segmentPrompt = videoPrompts[i];

      send({
        type: "scene-status",
        status: `Submitting video segment ${i + 1}/${segmentCount}...`,
        phase: "submitting",
        index: i,
      });

      jobSubmissions.push(
        submitKlingJob(startFrame, endFrame, segmentPrompt, duration, aspectRatio)
          .then((result) => ({ index: i, requestId: result.request_id, status: "submitted" }))
          .catch((err) => ({ index: i, error: err.message, status: "failed" }))
      );
    }

    const submissions = await Promise.allSettled(jobSubmissions);
    const activeJobs = [];

    for (const result of submissions) {
      const job = result.status === "fulfilled" ? result.value : { index: -1, error: "Promise rejected", status: "failed" };
      if (job.status === "submitted") {
        activeJobs.push(job);
        send({
          type: "scene-submitted",
          index: job.index,
          requestId: job.requestId,
          status: `Segment ${job.index + 1} queued`,
        });
      } else {
        send({
          type: "scene-error",
          index: job.index,
          status: `Segment ${job.index + 1} submit failed: ${job.error}`,
        });
      }
    }

    if (activeJobs.length === 0) {
      send({ type: "scene-error", status: "All video submissions failed" });
      res.end();
      return;
    }

    send({
      type: "scene-status",
      status: `${activeJobs.length} videos generating. Polling for results...`,
      phase: "polling",
    });

    // Step 4: Poll all jobs concurrently
    const pollPromises = activeJobs.map((job) =>
      pollKlingJob(job.requestId)
        .then(async (result) => {
          if (result.video && result.video.url) {
            const videoName = `${sessionId}_segment_${String(job.index).padStart(2, "0")}.mp4`;
            const localUrl = await downloadVideo(result.video.url, videoName);

            send({
              type: "scene-video",
              index: job.index,
              url: localUrl,
              status: `Segment ${job.index + 1} complete`,
            });

            return { index: job.index, url: localUrl, status: "complete" };
          }
          throw new Error("No video in result");
        })
        .catch((err) => {
          send({
            type: "scene-error",
            index: job.index,
            status: `Segment ${job.index + 1} failed: ${err.message}`,
          });
          return { index: job.index, error: err.message, status: "failed" };
        })
    );

    const results = await Promise.allSettled(pollPromises);
    const completedVideos = results
      .map((r) => (r.status === "fulfilled" ? r.value : null))
      .filter((v) => v && v.status === "complete")
      .sort((a, b) => a.index - b.index);

    send({
      type: "scene-complete",
      total: segmentCount,
      completed: completedVideos.length,
      videos: completedVideos.map((v) => v.url),
      sessionId,
    });
  } catch (err) {
    send({ type: "scene-error", status: `Fatal error: ${err.message}` });
  }

  res.end();
});

// ═══════════════════════════════════════════════════════
// Single Frame Regeneration
// ═══════════════════════════════════════════════════════
app.post("/api/regenerate-frame", async (req, res) => {
  const { imageFilename, identityAnchor, frameAction, frameLabel, index, aspectRatio = "16:9", sessionId } = req.body;

  if (!imageFilename || !identityAnchor || !frameAction) {
    return res.status(400).json({ error: "imageFilename, identityAnchor, and frameAction required" });
  }

  try {
    const imagePath = path.join(uploadsDir, imageFilename);
    if (!fs.existsSync(imagePath)) {
      return res.status(404).json({ error: "Original image not found" });
    }

    const fileBuffer = fs.readFileSync(imagePath);
    const ext = path.extname(imagePath).slice(1) || "png";
    const mimeType = `image/${ext === "jpg" ? "jpeg" : ext}`;
    const dataUri = `data:${mimeType};base64,${fileBuffer.toString("base64")}`;

    // New random seed for variety
    const newSeed = Math.floor(Math.random() * 100000);
    const framePrompt = `${identityAnchor}. ${frameAction}`;

    const result = await generateFrame([dataUri], framePrompt, newSeed, aspectRatio);

    if (result.images && result.images.length > 0) {
      const sid = sessionId || uuidv4().slice(0, 8);
      const frameNum = String(index).padStart(2, "0");
      const frameName = `${sid}_frame_${frameNum}_r${Date.now()}.png`;
      const localUrl = await downloadImage(result.images[0].url, frameName);
      return res.json({ url: localUrl, index, seed: newSeed });
    }

    res.status(500).json({ error: "No images returned" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════
// Single Video Segment Regeneration
// ═══════════════════════════════════════════════════════
app.post("/api/regenerate-segment", async (req, res) => {
  const { startFrameUrl, endFrameUrl, prompt, index, duration = "5", aspectRatio = "16:9", sessionId } = req.body;

  if (!startFrameUrl || !endFrameUrl || !prompt) {
    return res.status(400).json({ error: "startFrameUrl, endFrameUrl, and prompt required" });
  }

  try {
    // Convert local URLs to data URIs
    const toDataUri = (url) => {
      const localPath = path.join(__dirname, url);
      if (fs.existsSync(localPath)) {
        const buf = fs.readFileSync(localPath);
        const ext = path.extname(localPath).slice(1) || "png";
        const mime = `image/${ext === "jpg" ? "jpeg" : ext}`;
        return `data:${mime};base64,${buf.toString("base64")}`;
      }
      return url;
    };

    const startUri = toDataUri(startFrameUrl);
    const endUri = toDataUri(endFrameUrl);

    // Submit Kling job
    const submission = await submitKlingJob(startUri, endUri, prompt, duration, aspectRatio);
    const requestId = submission.request_id;

    // Poll until complete
    const result = await pollKlingJob(requestId);

    if (result.video && result.video.url) {
      const sid = sessionId || uuidv4().slice(0, 8);
      const videoName = `${sid}_segment_${String(index).padStart(2, "0")}_r${Date.now()}.mp4`;
      const localUrl = await downloadVideo(result.video.url, videoName);
      return res.json({ url: localUrl, index });
    }

    res.status(500).json({ error: "No video in result" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════
// Assemble Scene — concat video segments via ffmpeg
// ═══════════════════════════════════════════════════════
app.post("/api/assemble-scene", async (req, res) => {
  const { videoUrls, sessionId } = req.body;

  if (!videoUrls || !Array.isArray(videoUrls) || videoUrls.length < 1) {
    return res.status(400).json({ error: "videoUrls array required" });
  }

  try {
    const sid = sessionId || uuidv4().slice(0, 8);
    const listFile = path.join(videosDir, `${sid}_concat_list.txt`);
    const outputFile = path.join(videosDir, `${sid}_final_scene.mp4`);

    // Build ffmpeg concat list
    const lines = videoUrls.map((url) => {
      const localPath = path.join(__dirname, url);
      return `file '${localPath}'`;
    });
    fs.writeFileSync(listFile, lines.join("\n"));

    // Try concat demuxer (fast, no re-encode)
    try {
      execSync(`ffmpeg -y -f concat -safe 0 -i "${listFile}" -c copy "${outputFile}"`, { timeout: 60000 });
    } catch {
      // Fallback: re-encode for compatibility
      execSync(`ffmpeg -y -f concat -safe 0 -i "${listFile}" -c:v libx264 -preset fast -crf 23 -c:a aac "${outputFile}"`, { timeout: 120000 });
    }

    // Clean up list file
    fs.unlinkSync(listFile);

    const localUrl = `/videos/${sid}_final_scene.mp4`;
    res.json({ url: localUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Storyboard Generator running at http://localhost:${PORT}`);
});
