import { useState, useRef, useEffect, useCallback } from "react";

const SCREENS = { UPLOAD: "upload", PERM: "perm", AR: "ar", ERROR: "error" };

function toGrayscale(canvas, x, y, w, h) {
  const ctx = canvas.getContext("2d");
  const data = ctx.getImageData(x, y, w, h).data;
  const gray = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    gray[i] = (data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114) / 255;
  }
  return gray;
}

function buildHistogram(gray, bins = 32) {
  const hist = new Float32Array(bins);
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    const idx = Math.min(bins - 1, Math.floor(v * bins));
    hist[idx]++;
  }
  const sum = gray.length;
  for (let i = 0; i < bins; i++) hist[i] /= sum;
  return hist;
}

function histSimilarity(h1, h2) {
  let sim = 0;
  for (let i = 0; i < h1.length; i++) sim += Math.min(h1[i], h2[i]);
  return sim;
}

function edgeDensity(gray, w, h) {
  let edges = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = gray[y * w + x + 1] - gray[y * w + x - 1];
      const gy = gray[(y + 1) * w + x] - gray[(y - 1) * w + x];
      if (Math.sqrt(gx * gx + gy * gy) > 0.15) edges++;
    }
  }
  return edges / (w * h);
}

export default function ARScanner() {
  const [screen, setScreen] = useState(SCREENS.UPLOAD);
  const [imgFile, setImgFile] = useState(null);
  const [vidFile, setVidFile] = useState(null);
  const [imgURL, setImgURL] = useState(null);
  const [vidURL, setVidURL] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [detected, setDetected] = useState(false);
  const [camReady, setCamReady] = useState(false);
  const [permStatus, setPermStatus] = useState("idle");
  const [threshold, setThreshold] = useState(0.68);
  const [checkEvery, setCheckEvery] = useState(5);
  const [debugOn, setDebugOn] = useState(true);
  const [debugInfo, setDebugInfo] = useState("");
  const [manualPlayRequired, setManualPlayRequired] = useState(false);
  const [overlayReady, setOverlayReady] = useState(false);
  const [bestRect, setBestRect] = useState(null);

  const videoRef = useRef(null);
  const overlayRef = useRef(null);
  const canvasRef = useRef(null);
  const targetCanvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const targetHistRef = useRef(null);
  const targetEdgeRef = useRef(null);
  const detectedRef = useRef(false);
  const scoreAvgRef = useRef(0);

  useEffect(() => {
    const ov = overlayRef.current;
    if (ov && vidURL) {
      setOverlayReady(false);
      setManualPlayRequired(false);
      ov.load();
    }
  }, [vidURL]);

  const handleImg = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setImgFile(f);
    const url = URL.createObjectURL(f);
    setImgURL(url);
  };

  const handleVid = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setVidFile(f);
    const url = URL.createObjectURL(f);
    setVidURL(url);
  };

  useEffect(() => {
    if (!imgURL) return;
    const img = new Image();
    img.onload = () => {
      const tc = targetCanvasRef.current || document.createElement("canvas");
      tc.width = 120;
      tc.height = 90;
      const tctx = tc.getContext("2d");
      tctx.drawImage(img, 0, 0, 120, 90);
      const gray = toGrayscale(tc, 0, 0, 120, 90);
      targetHistRef.current = buildHistogram(gray);
      targetEdgeRef.current = edgeDensity(gray, 120, 90);
    };
    img.src = imgURL;
  }, [imgURL]);

  const requestCamera = useCallback(async () => {
    setPermStatus("asking");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      setScreen(SCREENS.AR);
      setPermStatus("granted");
    } catch (err) {
      setPermStatus("denied");
      if (err.name === "NotAllowedError") {
        setErrorMsg(
          "Camera permission was denied.\n\nTo fix:\n• Click the lock in your browser address bar\n• Set Camera → Allow\n• Refresh and try again"
        );
      } else if (err.name === "NotFoundError") {
        setErrorMsg("No camera found on this device.");
      } else {
        setErrorMsg("Camera error: " + err.name + " — " + err.message);
      }
      setScreen(SCREENS.ERROR);
    }
  }, []);

  useEffect(() => {
    if (screen !== SCREENS.AR || !streamRef.current) return;
    const vid = videoRef.current;
    if (!vid) return;
    vid.srcObject = streamRef.current;
    vid.onloadedmetadata = () => {
      vid.play().catch(() => {});
      setCamReady(true);
    };
  }, [screen]);

  useEffect(() => {
    if (!camReady || screen !== SCREENS.AR) return;
    const camVid = videoRef.current;
    const canvas = canvasRef.current;
    const ovVid = overlayRef.current;
    if (!canvas || !camVid) return;

    const ctx = canvas.getContext("2d");
    let frameCount = 0;

    const loop = () => {
      rafRef.current = requestAnimationFrame(loop);
      if (camVid.readyState < 2) return;

      const vw = camVid.videoWidth;
      const vh = camVid.videoHeight;
      canvas.width = vw;
      canvas.height = vh;
      ctx.drawImage(camVid, 0, 0, vw, vh);

      frameCount++;
      if (frameCount % checkEvery === 0 && targetHistRef.current) {
        const centers = [0.25, 0.5, 0.75];
        const sw = Math.floor(vw * 0.34);
        const sh = Math.floor(vh * 0.34);
        let best = { score: -Infinity, sx: 0, sy: 0, histSim: 0, edgeDiff: 0 };
        for (let cy of centers) {
          for (let cx of centers) {
            const sx = Math.max(0, Math.min(vw - sw, Math.floor(vw * cx - sw / 2)));
            const sy = Math.max(0, Math.min(vh - sh, Math.floor(vh * cy - sh / 2)));
            const gray = toGrayscale(canvas, sx, sy, sw, sh);
            const hist = buildHistogram(gray);
            const edge = edgeDensity(gray, sw, sh);
            const histSim = histSimilarity(hist, targetHistRef.current);
            const edgeDiff = Math.abs(edge - targetEdgeRef.current);
            const score = histSim - edgeDiff * 0.5;
            if (score > best.score) best = { score, sx, sy, histSim, edgeDiff };
          }
        }
        scoreAvgRef.current = scoreAvgRef.current === 0 ? best.score : best.score * 0.7 + scoreAvgRef.current * 0.3;
        const nowDetected = scoreAvgRef.current > threshold;
        setBestRect({ x: best.sx, y: best.sy, w: sw, h: sh });
        if (debugOn) {
          setDebugInfo(`score:${best.score.toFixed(3)} avg:${scoreAvgRef.current.toFixed(3)} hist:${best.histSim.toFixed(3)} edgeΔ:${best.edgeDiff.toFixed(3)}`);
          ctx.strokeStyle = nowDetected ? "rgba(22,163,74,0.9)" : "rgba(37,99,235,0.9)";
          ctx.lineWidth = 4;
          ctx.strokeRect(best.sx, best.sy, sw, sh);
        }
        if (nowDetected !== detectedRef.current) {
          detectedRef.current = nowDetected;
          setDetected(nowDetected);
          if (nowDetected && ovVid) {
            const p = ovVid.play();
            if (p && typeof p.catch === "function") {
              p.catch(() => setManualPlayRequired(true));
            }
          } else if (ovVid) {
            ovVid.pause();
            ovVid.currentTime = 0;
            setManualPlayRequired(false);
          }
        }
      }
    };
    loop();

    const handleResize = () => {
      if (!canvas || !camVid) return;
      canvas.width = camVid.videoWidth;
      canvas.height = camVid.videoHeight;
    };
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("resize", handleResize);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [camReady, screen]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      const str = streamRef.current;
      if (str) {
        str.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, []);

  const stopCamera = () => {
    const str = streamRef.current;
    if (str) {
      str.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCamReady(false);
    setScreen(SCREENS.UPLOAD);
    setDetected(false);
    detectedRef.current = false;
  };

  return (
    <div className="ar-root">
      {screen === SCREENS.UPLOAD && (
        <div className="ar-card">
          <div className="ar-card-head">
            <h1>AR Scanner</h1>
            <p>Upload a target image and an overlay video, then start the camera.</p>
          </div>
          <label className="ar-field">
            <span>Target image</span>
            <input type="file" accept="image/*" onChange={handleImg} />
          </label>
          <label className="ar-field">
            <span>Overlay video</span>
            <input type="file" accept="video/*" onChange={handleVid} />
          </label>
          <div className="ar-controls">
            <label className="ar-slider">
              <span>Detection threshold ({threshold.toFixed(2)})</span>
              <input type="range" min="0.50" max="0.90" step="0.01" value={threshold} onChange={(e) => setThreshold(parseFloat(e.target.value))} />
            </label>
            <label className="ar-slider">
              <span>Check every N frames ({checkEvery})</span>
              <input type="range" min="2" max="12" step="1" value={checkEvery} onChange={(e) => setCheckEvery(parseInt(e.target.value))} />
            </label>
            <label className="ar-checkbox">
              <input type="checkbox" checked={debugOn} onChange={(e) => setDebugOn(e.target.checked)} />
              <span>Show debug</span>
            </label>
          </div>
          <button className={`ar-button ${imgURL && vidURL ? "primary" : "disabled"}`} onClick={requestCamera} disabled={!imgURL || !vidURL}>
            Start Camera
          </button>
          {!imgURL || !vidURL ? <p className="ar-hint">Select both image and video to continue.</p> : null}
        </div>
      )}

      {screen === SCREENS.ERROR && (
        <div className="ar-card">
          <div className="ar-card-head">
            <h2>Permission Error</h2>
          </div>
          <pre className="ar-error">{errorMsg}</pre>
          <button className="ar-button primary" onClick={() => setScreen(SCREENS.UPLOAD)}>
            Back
          </button>
        </div>
      )}

      {screen === SCREENS.AR && (
        <div className="ar-stage">
          <video ref={videoRef} playsInline muted className="ar-hidden" />
          <canvas ref={canvasRef} className="ar-canvas" />
          <video
            ref={overlayRef}
            src={vidURL || undefined}
            playsInline
            muted
            loop
            preload="auto"
            className={`ar-overlay ${detected ? "visible" : "hidden"}`}
            onCanPlay={() => setOverlayReady(true)}
            onPlay={() => setManualPlayRequired(false)}
            onPause={() => setDetected(false)}
            onError={() => setManualPlayRequired(true)}
          />
          <div className="ar-stage-top">
            <span className={`ar-badge ${detected ? "ok" : "scan"}`}>{detected ? "Target Detected" : "Scanning..."}</span>
            <button className="ar-button danger" onClick={stopCamera}>Stop</button>
          </div>
          {debugOn ? <div className="ar-debug">{debugInfo || "sampling..."}</div> : null}
          {detected && manualPlayRequired ? (
            <button
              className="ar-button primary ar-playprompt"
              onClick={() => {
                const ov = overlayRef.current;
                if (ov) {
                  const p = ov.play();
                  if (p && typeof p.catch === "function") p.catch(() => {});
                }
              }}
            >
              Tap to play overlay
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
