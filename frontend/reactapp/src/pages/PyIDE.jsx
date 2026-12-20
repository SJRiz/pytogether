import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { jwtDecode } from "jwt-decode";
import { saveAs } from 'file-saver';
import { jsPDF } from "jspdf";
import { Document, Packer, Paragraph, TextRun } from 'docx';
import { Send, Check, X, Edit2, Pencil, Highlighter, Eraser, Eye, EyeOff, Trash2, Phone, PhoneOff, Mic, MicOff, Wifi, Share2, RotateCcw, RotateCw, Shield, RefreshCw } from "lucide-react";

// CodeMirror
import CodeMirror from "@uiw/react-codemirror";
import { StateField, StateEffect, Transaction, EditorState } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { pyTogetherEditorTheme } from "../editor/editorTheme";

// Y.js
import * as Y from 'yjs';
import { yCollab } from 'y-codemirror.next';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
import { throttle } from "lodash";

// API
import axios from "axios";
import api from "../../axiosConfig";

// Hooks & Components
import CodeLayout from "../components/CodeLayout";
import ConsoleEntry from "../components/ConsoleEntry";
import ShellPane from "../components/ShellPane";
import DisplayPane from "../components/DisplayPane";
import { getDisplayTitle } from "../utils/displayHelpers";
import { ShareModal } from "../components/Modals/ShareModal";
import ProTeaserModal from "../components/ProTeaserModal";
import { usePyRunner } from "../hooks/usePyRunner";
import { useShell } from "../hooks/useShell";
import { useVoiceChat } from "../hooks/useVoiceChat";
import { useSharedCanvas } from "../hooks/useSharedCanvas";
import { usePythonEditor } from "../hooks/usePythonEditor";
import { createExecutionLock } from "../pyrunner/shell/executionLock";
import {
  loadPersistedYDoc,
  savePersistedYDoc,
  clearPersistedYDoc,
  saveEmergencyLocalBackup,
  clearEmergencyLocalBackup,
} from "../utils/ydocStorage";
import {
  uint8ToBase64,
  base64ToUint8,
  isEmptyYjsUpdate,
  mergePendingUpdates,
  getEffectiveYDocByteLength,
  isJwtExpiringSoon,
  applyTextReplacement,
  reconcileServerSync,
} from "../utils/yjsHelpers";

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MAX_RECONNECT_ATTEMPTS = 12;
const MAX_PENDING_QUEUE = 200;
const PING_INTERVAL_MS = 5000;
const PONG_TIMEOUT_MS = 15000;
const TYPING_FLUSH_MS = 50;
const AWARENESS_THROTTLE_MS = 50;
const MAX_DOC_BYTES = 70 * 1024;
const WARN_DOC_BYTES = 60 * 1024;

// Keep basicSetup stable so PyIDE re-renders don't reconfigure CodeMirror
const EDITOR_BASIC_SETUP = {
  lineNumbers: true,
  foldGutter: true,
  dropCursor: false,
  allowMultipleSelections: false,
  indentOnInput: true,
  bracketMatching: true,
  closeBrackets: true,
  autocompletion: true,
  highlightSelectionMatches: true,
  searchKeymap: true,
};

// ERROR LINE DECORATION SETUP
const errorLineDeco = Decoration.line({ class: "cm-error-line" });
const addErrorEffect = StateEffect.define();
const removeErrorEffect = StateEffect.define();
const errorLineField = StateField.define({
  create() { return Decoration.none; },
  update(value, tr) {
    value = value.map(tr.changes);
    for (let e of tr.effects) {
      if (e.is(addErrorEffect)) value = Decoration.set([errorLineDeco.range(tr.state.doc.line(e.value).from)]);
      else if (e.is(removeErrorEffect)) value = Decoration.none;
    }
    return value;
  },
  provide: f => EditorView.decorations.from(f)
});

export default function PyIDE({ groupId: propGroupId, projectId: propProjectId, projectName: propProjectName }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { groupId: urlGroupId, projectId: urlProjectId } = useParams();

  // Params
  const groupId = urlGroupId || propGroupId || location.state?.groupId;
  const projectId = urlProjectId || propProjectId || location.state?.projectId;
  const [projectName, setProjectName] = useState(propProjectName || location.state?.projectName || "Loading...");

  // State
  const [code, setCode] = useState('# Loading code...\n# If this message stays for more than 10 seconds, please refresh the page.');
  const [isConnected, setIsConnected] = useState(false);
  const [connectedUsers, setConnectedUsers] = useState([]);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [isEditingName, setIsEditingName] = useState(false);
  const [tempName, setTempName] = useState(projectName);
  const [showShareModal, setShowShareModal] = useState(false);
  const [editorCrashed, setEditorCrashed] = useState(false);
  const [showSizeWarning, setShowSizeWarning] = useState(false);
  const [sizeLimitExceeded, setSizeLimitExceeded] = useState(false);
  const [isSynced, setIsSynced] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('connecting');
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [unsentCount, setUnsentCount] = useState(0);
  const [docRevision, setDocRevision] = useState(0);
  const [pendingDeletion, setPendingDeletion] = useState(null);
  const [showTimestamps, setShowTimestamps] = useState(() => localStorage.getItem('consoleShowTimestamps') !== 'false');
  const [isGroupOwner, setIsGroupOwner] = useState(false);
  const [proWaitlistSignedUp, setProWaitlistSignedUp] = useState(false);
  const [proTeaserFeature, setProTeaserFeature] = useState(null);
  const [activeConsoleTab, setActiveConsoleTab] = useState("console");
  const [executionOwner, setExecutionOwner] = useState(null);

  const executionLockRef = useRef(null);
  if (!executionLockRef.current) {
    executionLockRef.current = createExecutionLock((owner) => setExecutionOwner(owner));
  }
  const executionLock = executionLockRef.current;

  useEffect(() => {
    localStorage.setItem('consoleShowTimestamps', String(showTimestamps));
  }, [showTimestamps]);

  const deletionWarningFilter = useMemo(() => EditorState.transactionFilter.of(tr => {
    const userEvent = tr.annotation(Transaction.userEvent);
    if (userEvent === "confirmed_large_deletion") return tr;

    const isTriggerEvent = userEvent === "delete.backward" ||
      userEvent === "delete.forward" ||
      userEvent === "delete.selection" ||
      userEvent === "delete.cut" ||
      userEvent === "input.type" ||
      userEvent === "input.paste";

    if (!isTriggerEvent) return tr;

    let deletedChars = 0;
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      deletedChars += (toA - fromA);
    });

    if (deletedChars > 4000) {
      setTimeout(() => setPendingDeletion(tr), 0);
      return [];
    }
    return tr;
  }), []);

  // Refs
  const ydocRef = useRef(null);
  const ytextRef = useRef(null);
  const awarenessRef = useRef(null);
  const codeUndoManagerRef = useRef(null);
  const wsRef = useRef(null);

  const editorViewRef = useRef(null);
  const isConnectedRef = useRef(false);
  const lastPingRef = useRef(null);
  const latencyRef = useRef(null);
  const unansweredPingSinceRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  const connectRef = useRef(null);
  const connectSeqRef = useRef(0);
  const isUnmountingRef = useRef(false);
  const isSyncedRef = useRef(false);
  const docEpochRef = useRef(null);
  const hasUnsyncedEditsRef = useRef(false);
  const pendingUpdatesRef = useRef([]);
  const unackedUpdatesRef = useRef(new Map());
  const nextUpdateIdRef = useRef(1);
  const flushTimerRef = useRef(null);
  const idbSaveTimerRef = useRef(null);
  const docCleanupRef = useRef(null);
  const authRetryUsedRef = useRef(false);
  const sizeLimitBlockedRef = useRef(false);
  const voiceRef = useRef(null);
  const runnerRef = useRef(null);

  // User ID
  const token = sessionStorage.getItem("access_token");
  const myUserId = token ? jwtDecode(token).user_id : "anon";

  // Grab the query string from the URL
  const searchParams = new URLSearchParams(location.search);

  // Look for the token in the URL first. Fallback to state just in case.
  const shareToken = searchParams.get("shareToken") || location.state?.shareToken;

  // Save session for "Welcome back" only after confirming project synced
  useEffect(() => {
    if (isSynced && groupId && projectId) {
      const projectData = {
        groupId,
        projectId,
        projectName,
        shareToken: shareToken || ""
      };

      localStorage.setItem('previousProjectData', JSON.stringify(projectData));
    }
  }, [isSynced, groupId, projectId, projectName, shareToken]);

  useEffect(() => {
    if (!location.state?.projectName && groupId && projectId) {
      const baseURL = import.meta.env.VITE_API_BASE_URL || '';
      const fetchName = async () => {
        const getWithToken = (t) => axios.get(`${baseURL}/groups/${groupId}/projects/${projectId}/`, {
          headers: t ? { Authorization: `Bearer ${t}` } : {},
          withCredentials: true,
        });
        try {
          let response;
          try {
            response = await getWithToken(sessionStorage.getItem("access_token"));
          } catch (err) {
            if (err?.response?.status === 401) {
              const refreshRes = await axios.post(`${baseURL}/api/auth/token/refresh/`, {}, { withCredentials: true });
              if (refreshRes.data?.access) {
                sessionStorage.setItem("access_token", refreshRes.data.access);
                api.defaults.headers.common['Authorization'] = `Bearer ${refreshRes.data.access}`;
                response = await getWithToken(refreshRes.data.access);
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          }
          // Update both the display name and the edit-input name
          setProjectName(response.data.project_name || "Untitled Project");
          setTempName(response.data.project_name || "Untitled Project");
        } catch (err) {
          console.error("Failed to fetch project details", err);
          let fallbackName = "Unknown Project";
          const status = err?.response?.status;
          if (status === 404 || status === 403) {
            try {
              const stored = JSON.parse(localStorage.getItem('previousProjectData') || 'null');
              if (stored && String(stored.projectId) === String(projectId)) {
                localStorage.removeItem('previousProjectData');
              }
            } catch (storageErr) {
              console.error("Failed to clear stale previousProjectData", storageErr);
            }
          } else {
            try {
              const cached = JSON.parse(localStorage.getItem('previousProjectData') || 'null');
              if (cached && String(cached.projectId) === String(projectId) && cached.projectName) {
                fallbackName = cached.projectName;
              }
            } catch {
              // ignore storage parse error
            }
          }
          setProjectName(fallbackName);
          setTempName(fallbackName);
        }
      };
      fetchName();
    }
  }, [groupId, projectId, location.state]);

  useEffect(() => {
    if (!groupId) return;
    let cancelled = false;
    api.get(`/api/pro-waitlist/eligibility/?group_id=${encodeURIComponent(groupId)}`)
      .then((res) => {
        if (cancelled) return;
        setIsGroupOwner(Boolean(res.data?.is_group_owner));
        const signedUp = Boolean(res.data?.already_signed_up);
        setProWaitlistSignedUp(signedUp);
        if (signedUp) {
          localStorage.setItem('pytogether_pro_waitlist_submitted', 'true');
        }
      })
      .catch(() => {
        // Non-fatal: keep Pro teaser controls hidden if check fails
      });
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  const handleOpenProTeaser = (feature) => {
    if (window.umami) {
      window.umami.track('pro_teaser_click', { feature });
    }
    setProTeaserFeature(feature);
  };

  // Update browser title to match project name
  useEffect(() => {
    document.title = `${projectName} - PyTogether`;
    return () => {
      document.title = "PyTogether";
    };
  }, [projectName]);

  // CUSTOM HOOKS
  const runner = usePyRunner({ executionLock });
  const shell = useShell({
    executionLock,
    isLoading: runner.isLoading,
    onImage: runner.handleImagePart,
    onUiMessage: runner.handleUiMessage,
  });
  const voice = useVoiceChat(wsRef, myUserId);
  const canvas = useSharedCanvas(ydocRef, awarenessRef, isConnected, isSynced, docRevision);
  const pyEditor = usePythonEditor(editorViewRef);

  const displayRunner = useMemo(
    () => ({ ...runner, isRunning: runner.isRunning || shell.state.busy }),
    [runner, shell.state.busy]
  );

  const handleSelectConsoleTab = (tab) => {
    setActiveConsoleTab(tab);
    if (tab === "shell") {
      if (typeof window !== "undefined" && window.umami?.track) {
        window.umami.track("shell_open");
      }
      setTimeout(() => shell.inputRef.current?.focus(), 0);
    }
  };

  const handleRun = () => {
    if (executionOwner === "shell" || shell.state.busy) return;
    setActiveConsoleTab("console");
    shell.notifyNamespaceReset();
    runner.runCode(ytextRef.current ? ytextRef.current.toString() : code);
  };

  runnerRef.current = runner;
  voiceRef.current = voice;
  isConnectedRef.current = isConnected;

  const syncEditorIndentOnCreate = pyEditor.syncEditorIndentOnCreate;
  const handleEditorChange = useCallback((value) => {
    if (!ytextRef.current && !isConnectedRef.current) setCode(value);
  }, []);
  const handleCreateEditor = useCallback((view) => {
    editorViewRef.current = view;
    syncEditorIndentOnCreate(view);
  }, [syncEditorIndentOnCreate]);

  useEffect(() => {
    if (isSynced && ytextRef.current) {
      pyEditor.applyDetectedIndent(ytextRef.current.toString());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSynced, docRevision]);

  const editorExtensions = useMemo(() => {
    if (!isSynced || !ytextRef.current || !awarenessRef.current) {
      return [];
    }
    return [
      ...pyEditor.baseExtensions,
      yCollab(ytextRef.current, awarenessRef.current, { undoManager: codeUndoManagerRef.current }),
      errorLineField,
      deletionWarningFilter,
    ];
  }, [isSynced, docRevision, pyEditor.baseExtensions, deletionWarningFilter]);

  // Global error boundary for CodeMirror crashes
  useEffect(() => {
    const handleError = (event) => {
      const errorMsg = event.error?.message || event.message || '';
      const errorStack = event.error?.stack || '';

      // Check if it's a CodeMirror/Y.js related crash
      if (errorMsg.includes('RangeError') ||
        errorMsg.includes('Invalid position') ||
        errorMsg.includes('yCollab') ||
        errorMsg.includes('awareness') ||
        errorStack.includes('y-codemirror') ||
        errorStack.includes('YRemoteSelectionsPluginValue') ||
        errorStack.includes('PluginInstance') ||
        errorMsg.toLowerCase().includes('codemirror')) {
        console.error("CodeMirror plugin crashed:", event.error || event.message);
        event.preventDefault();
        setEditorCrashed(true);
      }
    };

    const handleRejection = (event) => {
      handleError({ error: event.reason, message: event.reason?.message });
    };

    window.addEventListener('error', handleError, true); // Use capture phase
    window.addEventListener('unhandledrejection', handleRejection);

    return () => {
      window.removeEventListener('error', handleError, true);
      window.removeEventListener('unhandledrejection', handleRejection);
    };
  }, []);

  // Active monitoring - check if yCollab plugin is responding
  useEffect(() => {
    if (!isSynced || !editorViewRef.current || !ytextRef.current || !awarenessRef.current) return;

    let lastYtextLength = ytextRef.current.length;
    let lastCheckFailed = false;
    let stuckLoadingCount = 0;

    const healthCheck = setInterval(() => {
      if (!editorViewRef.current || !ytextRef.current || editorCrashed) return;

      try {
        const currentLength = ytextRef.current.length;
        const editorText = editorViewRef.current.state.doc.toString();
        const ytextContent = ytextRef.current.toString();

        // Detect stuck placeholder or blank editor when Y.Text actually has content
        const isLoadingPlaceholder = editorText.includes('# Loading code...') && !ytextContent.includes('# Loading code...');
        const isBlankOutOfSync = editorText === '' && currentLength > 0;
        if (isLoadingPlaceholder || isBlankOutOfSync) {
          stuckLoadingCount++;
          if (stuckLoadingCount > 5) {
            console.error("Editor stuck or out of sync with Y.Text - likely crashed");
            setEditorCrashed(true);
          }
        } else {
          stuckLoadingCount = 0;
        }

        if (editorText !== ytextContent && currentLength === lastYtextLength && currentLength > 0) {
          if (lastCheckFailed) {
            console.error("CodeMirror yCollab plugin not syncing - detected silent failure");
            setEditorCrashed(true);
          } else {
            lastCheckFailed = true;
          }
        } else {
          lastCheckFailed = false;
        }

        lastYtextLength = currentLength;

        // Try a tiny dispatch to test if plugin is responsive
        editorViewRef.current.dispatch({ effects: [] });
      } catch (e) {
        console.error("Health check detected editor crash:", e);
        setEditorCrashed(true);
      }
    }, 2000);

    return () => clearInterval(healthCheck);
  }, [isSynced, docRevision, editorCrashed]);

  const handleManualReconnect = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    reconnectAttemptRef.current = 0;
    setReconnectAttempt(0);
    setConnectionStatus('reconnecting');
    connectRef.current?.();
  };

  // WEBSOCKET & YJS LIFECYCLE (Y.Doc outlives transient socket disconnects & persists to IndexedDB)
  useEffect(() => {
    if (!groupId || !projectId) {
      console.error('Missing groupId or projectId');
      alert("Could not connect to the project. Redirecting back to groups.");
      navigate("/home");
      return;
    }

    isUnmountingRef.current = false;
    isSyncedRef.current = false;
    setIsSynced(false);
    setIsConnected(false);
    setConnectionStatus('connecting');
    setReconnectAttempt(0);
    reconnectAttemptRef.current = 0;
    docEpochRef.current = null;
    hasUnsyncedEditsRef.current = false;
    pendingUpdatesRef.current = [];
    unackedUpdatesRef.current = new Map();
    setUnsentCount(0);
    setSizeLimitExceeded(false);
    sizeLimitBlockedRef.current = false;
    authRetryUsedRef.current = false;

    const refreshUnsentCount = () => {
      const queued = pendingUpdatesRef.current.length + unackedUpdatesRef.current.size;
      if (queued > 0) {
        setUnsentCount(queued);
      } else if (hasUnsyncedEditsRef.current) {
        setUnsentCount(1);
      } else {
        setUnsentCount(0);
      }
    };

    const scheduleIdbSave = (unsyncedFlag, immediate = false) => {
      if (idbSaveTimerRef.current) {
        clearTimeout(idbSaveTimerRef.current);
        idbSaveTimerRef.current = null;
      }
      const runSave = () => {
        const currentDoc = ydocRef.current;
        if (!currentDoc) return;
        const encoded = Y.encodeStateAsUpdate(currentDoc);
        savePersistedYDoc(projectId, {
          state: encoded,
          docEpoch: docEpochRef.current,
          unsynced: unsyncedFlag,
        });
      };
      if (immediate) {
        runSave();
      } else {
        idbSaveTimerRef.current = setTimeout(() => {
          idbSaveTimerRef.current = null;
          runSave();
        }, 250);
      }
    };

    const flushUpdates = () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (sizeLimitBlockedRef.current || pendingUpdatesRef.current.length === 0) return;

      const batch = pendingUpdatesRef.current;
      const merged = mergePendingUpdates(batch);
      if (!merged || isEmptyYjsUpdate(merged)) {
        pendingUpdatesRef.current = [];
        refreshUnsentCount();
        return;
      }

      const updateId = nextUpdateIdRef.current++;
      pendingUpdatesRef.current = [];
      unackedUpdatesRef.current.set(updateId, merged);
      refreshUnsentCount();

      try {
        ws.send(JSON.stringify({
          type: 'update',
          update_b64: uint8ToBase64(merged),
          update_id: updateId,
        }));
      } catch (err) {
        console.error("Failed to send Yjs update:", err);
        unackedUpdatesRef.current.delete(updateId);
        pendingUpdatesRef.current = [merged, ...pendingUpdatesRef.current];
        refreshUnsentCount();
      }
    };

    const bindYDocInstance = (ydoc, { initialEpoch = null, initialUnsynced = false } = {}) => {
      const ytext = ydoc.getText('codetext');
      const codeUndoManager = new Y.UndoManager(ytext, {
        trackedOrigins: new Set([null]),
        captureTimeout: 150,
      });
      const awareness = new Awareness(ydoc);

      ydocRef.current = ydoc;
      ytextRef.current = ytext;
      codeUndoManagerRef.current = codeUndoManager;
      awarenessRef.current = awareness;
      docEpochRef.current = initialEpoch;
      hasUnsyncedEditsRef.current = Boolean(initialUnsynced);

      const updateHandler = (update, origin) => {
        if (origin === 'server' || origin === 'idb' || origin === 'epoch-replace') return;

        if (origin !== 'remote' && runnerRef.current?.errorLine) {
          runnerRef.current.setErrorLine(null);
        }

        // If user edited back under 70 KB, request a state-vector sync so rejected edits aren't missed
        let recoveredFromSizeLimit = false;
        if (sizeLimitBlockedRef.current) {
          const encodedBytes = getEffectiveYDocByteLength(ydoc, WARN_DOC_BYTES);
          if (encodedBytes <= MAX_DOC_BYTES) {
            sizeLimitBlockedRef.current = false;
            recoveredFromSizeLimit = true;
            if (flushTimerRef.current) {
              clearTimeout(flushTimerRef.current);
              flushTimerRef.current = null;
            }
            const openWs = wsRef.current;
            if (openWs && openWs.readyState === WebSocket.OPEN && isSyncedRef.current) {
              setTimeout(() => {
                if (openWs.readyState === WebSocket.OPEN && ydocRef.current) {
                  openWs.send(JSON.stringify({
                    type: 'sync_step1',
                    sv_b64: uint8ToBase64(Y.encodeStateVector(ydocRef.current)),
                    doc_epoch: docEpochRef.current,
                  }));
                }
              }, 250);
            }
          }
        }

        pendingUpdatesRef.current.push(update);
        if (pendingUpdatesRef.current.length > MAX_PENDING_QUEUE) {
          pendingUpdatesRef.current = [Y.mergeUpdates(pendingUpdatesRef.current)];
        }
        hasUnsyncedEditsRef.current = true;
        refreshUnsentCount();
        scheduleIdbSave(true);

        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN && isSyncedRef.current && !sizeLimitBlockedRef.current && !recoveredFromSizeLimit) {
          if (!flushTimerRef.current) {
            flushTimerRef.current = setTimeout(() => {
              flushTimerRef.current = null;
              flushUpdates();
            }, TYPING_FLUSH_MS);
          }
        }
      };

      const awarenessHandler = ({ added, updated, removed }) => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const clients = [...added, ...updated, ...removed];
        if (clients.length === 0) return;
        const update = encodeAwarenessUpdate(awareness, clients);
        try {
          ws.send(JSON.stringify({ type: 'awareness', update_b64: uint8ToBase64(update) }));
        } catch {
          // Ignore transient send errors on awareness
        }
      };
      const throttledAwarenessHandler = throttle(awarenessHandler, AWARENESS_THROTTLE_MS, { leading: true, trailing: true });
      const handleAwarenessUpdate = (changes, origin) => {
        if (origin !== 'local') return;
        throttledAwarenessHandler(changes);
      };

      ydoc.on('update', updateHandler);
      awareness.on('update', handleAwarenessUpdate);

      return () => {
        ydoc.off('update', updateHandler);
        awareness.off('update', handleAwarenessUpdate);
        throttledAwarenessHandler.cancel();
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
        codeUndoManager.destroy();
        awareness.destroy();
        ydoc.destroy();
      };
    };

    const replaceYDocForNewEpoch = (
      serverStateBytes,
      serverSvBytes,
      newEpoch,
      preservedOfflineText,
      preservedOfflineDrawings = null
    ) => {
      const prevUserAwareness = awarenessRef.current?.getLocalState()?.user || null;
      docCleanupRef.current?.();
      pendingUpdatesRef.current = [];
      unackedUpdatesRef.current.clear();

      const freshDoc = new Y.Doc();
      if (serverStateBytes && !isEmptyYjsUpdate(serverStateBytes)) {
        Y.applyUpdate(freshDoc, serverStateBytes, 'epoch-replace');
      }

      docCleanupRef.current = bindYDocInstance(freshDoc, {
        initialEpoch: newEpoch,
        initialUnsynced: false,
      });

      if (prevUserAwareness && awarenessRef.current) {
        awarenessRef.current.setLocalStateField("user", prevUserAwareness);
      }

      let restored = false;
      if (preservedOfflineText !== null && preservedOfflineText !== freshDoc.getText('codetext').toString()) {
        applyTextReplacement(freshDoc, preservedOfflineText, 'epoch-recovery');
        restored = true;
      }
      if (preservedOfflineDrawings && preservedOfflineDrawings.length > 0 && freshDoc.getArray('drawings').length === 0) {
        freshDoc.transact(() => {
          freshDoc.getArray('drawings').push(preservedOfflineDrawings);
        }, 'epoch-recovery');
        restored = true;
      }
      if (!restored) {
        hasUnsyncedEditsRef.current = false;
        refreshUnsentCount();
        scheduleIdbSave(false, true);
      }

      // If applyTextReplacement ran, send missing diff immediately when socket is open
      if (serverSvBytes && pendingUpdatesRef.current.length > 0 && wsRef.current?.readyState === WebSocket.OPEN) {
        flushUpdates();
      }
      setDocRevision((r) => r + 1);
    };

    let pinger = null;

    const scheduleReconnect = () => {
      if (isUnmountingRef.current) return;
      if (reconnectTimerRef.current) return;

      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        setConnectionStatus('disconnected');
        voiceRef.current?.leaveCall();
        return;
      }

      const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttemptRef.current, RECONNECT_DELAYS_MS.length - 1)];
      reconnectAttemptRef.current += 1;
      setReconnectAttempt(reconnectAttemptRef.current);
      setConnectionStatus('reconnecting');

      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        connectRef.current?.();
      }, delay);
    };

    const buildWsUrl = (activeToken) => {
      const isDev = import.meta.env.DEV;
      const isOfficialProd = window.location.hostname === 'pytogether.org' || window.location.hostname === 'www.pytogether.org';

      let wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let wsHost = window.location.host;

      if (isDev) {
        wsProtocol = 'ws:';
        wsHost = 'localhost:8000';
      } else if (isOfficialProd) {
        wsProtocol = 'wss:';
        wsHost = 'api.pytogether.org';
      }

      let tokenParam = activeToken ? `?token=${activeToken}` : "?";
      if (shareToken) {
        tokenParam += `&share_token=${shareToken}`;
      }
      return `${wsProtocol}//${wsHost}/ws/groups/${groupId}/projects/${projectId}/code/${tokenParam}`;
    };

    const refreshAccessTokenQuietly = async () => {
      try {
        // Bypass api interceptors so a network blip doesn't trigger the global System Offline screen
        const baseURL = import.meta.env.VITE_API_BASE_URL || '';
        const res = await axios.post(`${baseURL}/api/auth/token/refresh/`, {}, { withCredentials: true });
        if (res.data?.access) {
          sessionStorage.setItem("access_token", res.data.access);
          api.defaults.headers.common['Authorization'] = `Bearer ${res.data.access}`;
          return res.data.access;
        }
      } catch (err) {
        console.warn("Access token refresh failed:", err);
      }
      return null;
    };

    const ensureFreshToken = async () => {
      const activeToken = sessionStorage.getItem("access_token");
      if (isJwtExpiringSoon(activeToken, 120)) {
        const refreshed = await refreshAccessTokenQuietly();
        if (refreshed) return refreshed;
      }
      return activeToken;
    };

    const handleSocketClosed = async (sock, closeCode = 1006) => {
      if (!sock || sock !== wsRef.current) return;
      console.log('Disconnected. Code:', closeCode);

      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      wsRef.current = null;
      if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
        try {
          sock.close();
        } catch {
          // Ignore close errors on already-dropping sockets
        }
      }

      if (pinger) {
        clearInterval(pinger);
        pinger = null;
      }
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }

      awarenessRef.current?.setLocalState(null);
      setIsConnected(false);

      // Move unacked updates back to pending so UI reflects unsynced state cleanly
      if (unackedUpdatesRef.current.size > 0) {
        const unackedList = Array.from(unackedUpdatesRef.current.values());
        unackedUpdatesRef.current.clear();
        pendingUpdatesRef.current = [...unackedList, ...pendingUpdatesRef.current];
        if (pendingUpdatesRef.current.length > MAX_PENDING_QUEUE) {
          pendingUpdatesRef.current = [Y.mergeUpdates(pendingUpdatesRef.current)];
        }
        refreshUnsentCount();
      }

      if (isUnmountingRef.current) return;

      // Auth rejections: allow one refresh retry for expired JWT (4001), never for 4003
      if (closeCode === 4003) {
        await clearPersistedYDoc(projectId);
        try {
          const stored = JSON.parse(localStorage.getItem('previousProjectData') || 'null');
          if (stored && String(stored.projectId) === String(projectId)) {
            localStorage.removeItem('previousProjectData');
          }
        } catch (storageErr) {
          console.error("Failed to clear stale previousProjectData", storageErr);
        }
        voiceRef.current?.leaveCall();
        navigate("/home");
        return;
      }

      if (closeCode === 4001) {
        if (!authRetryUsedRef.current) {
          authRetryUsedRef.current = true;
          const refreshed = await refreshAccessTokenQuietly();
          if (refreshed) {
            scheduleReconnect();
            return;
          }
        }
        voiceRef.current?.leaveCall();
        navigate("/home");
        return;
      }

      // If the user reloaded offline with unsaved IndexedDB work, unlock editor for local draft
      if (!isSyncedRef.current && hasUnsyncedEditsRef.current && ytextRef.current) {
        isSyncedRef.current = true;
        setIsSynced(true);
      }

      if (navigator.onLine === false) {
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        setConnectionStatus('reconnecting');
        return;
      }

      scheduleReconnect();
    };

    const connect = async () => {
      if (isUnmountingRef.current) return;
      const myConnectSeq = ++connectSeqRef.current;

      if (wsRef.current) {
        const prev = wsRef.current;
        prev.onopen = null;
        prev.onmessage = null;
        prev.onerror = null;
        prev.onclose = null;
        if (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING) {
          prev.close();
        }
        wsRef.current = null;
      }
      if (pinger) {
        clearInterval(pinger);
        pinger = null;
      }

      if (navigator.onLine === false) {
        setIsConnected(false);
        setConnectionStatus('reconnecting');
        if (!isSyncedRef.current && hasUnsyncedEditsRef.current && ytextRef.current) {
          isSyncedRef.current = true;
          setIsSynced(true);
        }
        return;
      }

      const activeToken = await ensureFreshToken();
      if (isUnmountingRef.current || myConnectSeq !== connectSeqRef.current) return;

      const ws = new WebSocket(buildWsUrl(activeToken));
      wsRef.current = ws;

      ws.onopen = () => {
        if (isUnmountingRef.current || ws !== wsRef.current) {
          ws.close();
          return;
        }
        console.log('WebSocket connected');
        unansweredPingSinceRef.current = null;

        if (voiceRef.current?.inVoiceCall) {
          try {
            ws.send(JSON.stringify({ type: 'join_voice' }));
          } catch {
            // Ignore transient failure
          }
        }

        let lastTickAt = Date.now();
        pinger = setInterval(() => {
          if (ws !== wsRef.current || ws.readyState !== WebSocket.OPEN) return;
          const now = Date.now();
          const throttled = (now - lastTickAt) > PING_INTERVAL_MS * 2.5;
          lastTickAt = now;

          // If Chrome throttled this background tab, send a fresh probe instead of dropping a healthy socket
          if (throttled) {
            unansweredPingSinceRef.current = null;
          } else if (
            unansweredPingSinceRef.current !== null &&
            now - unansweredPingSinceRef.current > PONG_TIMEOUT_MS
          ) {
            console.warn('WebSocket pong timeout — dropping half-open socket to reconnect');
            handleSocketClosed(ws, 1006);
            return;
          }

          lastPingRef.current = now;
          if (unansweredPingSinceRef.current === null) {
            unansweredPingSinceRef.current = now;
          }
          try {
            ws.send(JSON.stringify({ type: 'ping', timestamp: lastPingRef.current }));
          } catch {
            ws.close();
          }
        }, PING_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        if (ws !== wsRef.current) return;
        unansweredPingSinceRef.current = null;
        try {
          const data = JSON.parse(event.data);
          switch (data.type) {
            case 'update':
              if (!isSyncedRef.current || !ydocRef.current) break;
              try {
                const update = base64ToUint8(data.update_b64);
                Y.applyUpdate(ydocRef.current, update, 'server');

                setTimeout(() => {
                  if (editorViewRef.current && ytextRef.current) {
                    const ytextContent = ytextRef.current.toString();
                    const editorContent = editorViewRef.current.state.doc.toString();

                    if (ytextContent.length > 0 && editorContent === '') {
                      console.error("Editor crashed: Y.js updated but editor is empty");
                      setEditorCrashed(true);
                    } else if (ytextContent.length > editorContent.length + 50) {
                      console.error("Editor crashed: Y.js has significantly more content");
                      setEditorCrashed(true);
                    }
                  }
                }, 1000);
              } catch (e) {
                console.error("Failed to apply Yjs update", e);
              }
              break;

            case 'sync':
            case 'sync_step2': {
              authRetryUsedRef.current = false;
              reconnectAttemptRef.current = 0;
              setReconnectAttempt(0);
              setIsConnected(true);
              setConnectionStatus('connected');
              const ydoc = ydocRef.current;
              if (!ydoc) break;

              const serverPayloadBytes = base64ToUint8(data.ydoc_b64 || data.update_b64);
              const serverSvBytes = data.sv_b64 ? base64ToUint8(data.sv_b64) : null;
              const res = reconcileServerSync({
                ydoc,
                currentEpoch: docEpochRef.current,
                serverPayloadBytes,
                serverSvBytes,
                serverEpoch: data.doc_epoch || null,
                hasUnsyncedEdits: hasUnsyncedEditsRef.current,
                epochMismatchFlag: Boolean(data.epoch_mismatch),
              });

              if (res.action === 'replace_epoch') {
                replaceYDocForNewEpoch(
                  serverPayloadBytes,
                  serverSvBytes,
                  res.docEpoch,
                  res.preservedOfflineText,
                  res.preservedOfflineDrawings
                );
                isSyncedRef.current = true;
                setIsSynced(true);
                break;
              }

              docEpochRef.current = res.docEpoch;
              isSyncedRef.current = true;
              setIsSynced(true);

              if (res.missingForServer && !sizeLimitBlockedRef.current) {
                // Re-send everything the server is missing (offline edits, pre-reload IDB edits, or half-open losses)
                pendingUpdatesRef.current = [];
                unackedUpdatesRef.current.clear();
                const updateId = nextUpdateIdRef.current++;
                unackedUpdatesRef.current.set(updateId, res.missingForServer);
                hasUnsyncedEditsRef.current = true;
                refreshUnsentCount();
                scheduleIdbSave(true);
                try {
                  ws.send(JSON.stringify({
                    type: 'update',
                    update_b64: uint8ToBase64(res.missingForServer),
                    update_id: updateId,
                  }));
                } catch {
                  unackedUpdatesRef.current.delete(updateId);
                  pendingUpdatesRef.current = [res.missingForServer];
                  refreshUnsentCount();
                }
              } else if (!res.missingForServer && (serverSvBytes || pendingUpdatesRef.current.length === 0)) {
                pendingUpdatesRef.current = [];
                unackedUpdatesRef.current.clear();
                hasUnsyncedEditsRef.current = false;
                setSizeLimitExceeded(false);
                sizeLimitBlockedRef.current = false;
                refreshUnsentCount();
                scheduleIdbSave(false);
              } else {
                flushUpdates();
              }
              break;
            }

            case 'ack':
              if (data.update_id !== undefined) {
                unackedUpdatesRef.current.delete(data.update_id);
                if (pendingUpdatesRef.current.length === 0 && unackedUpdatesRef.current.size === 0) {
                  hasUnsyncedEditsRef.current = false;
                  setSizeLimitExceeded(false);
                  sizeLimitBlockedRef.current = false;
                  scheduleIdbSave(false);
                }
                refreshUnsentCount();
              }
              break;

            case 'error':
              if (data.code === 'size_limit') {
                if (data.update_id !== undefined) {
                  unackedUpdatesRef.current.delete(data.update_id);
                }
                sizeLimitBlockedRef.current = true;
                setSizeLimitExceeded(true);
                setShowSizeWarning(true);
                refreshUnsentCount();
              } else if (data.code === 'lock_error') {
                if (data.update_id !== undefined && unackedUpdatesRef.current.has(data.update_id)) {
                  const retryBytes = unackedUpdatesRef.current.get(data.update_id);
                  unackedUpdatesRef.current.delete(data.update_id);
                  pendingUpdatesRef.current.unshift(retryBytes);
                  refreshUnsentCount();
                }
                setTimeout(() => {
                  if (ws.readyState === WebSocket.OPEN && ydocRef.current) {
                    const sv = Y.encodeStateVector(ydocRef.current);
                    ws.send(JSON.stringify({
                      type: 'sync_step1',
                      sv_b64: uint8ToBase64(sv),
                      doc_epoch: docEpochRef.current,
                    }));
                  }
                }, 500);
              }
              break;

            case 'awareness':
              setTimeout(() => {
                if (isUnmountingRef.current || !isSyncedRef.current || !awarenessRef.current) return;
                try {
                  const awarenessUpdate = base64ToUint8(data.update_b64);
                  applyAwarenessUpdate(awarenessRef.current, awarenessUpdate, 'remote');
                } catch (e) {
                  console.error("Failed to apply awareness update", e);
                }
              }, 100);
              break;

            case 'remove_awareness': {
              const uid = data.user_id;
              setTimeout(() => {
                if (isUnmountingRef.current) return;
                const awareness = awarenessRef.current;
                if (!awareness) return;
                const clientsToRemove = [];
                awareness.getStates().forEach((state, clientID) => {
                  if (state.user && String(state.user.id) === String(uid)) clientsToRemove.push(clientID);
                });
                if (clientsToRemove.length > 0) {
                  awareness.states = new Map([...awareness.getStates()].filter(([id]) => !clientsToRemove.includes(id)));
                  awareness.emit('change', [{ added: [], updated: [], removed: clientsToRemove }, 'remote']);
                }
              }, 100);
              break;
            }

            case 'connection':
              authRetryUsedRef.current = false;
              if (data.users && awarenessRef.current) {
                const me = data.users.find(u => String(u.id) === String(myUserId));
                if (me) {
                  const userState = {
                    id: me.id,
                    name: me.email ? me.email.split('@')[0] : 'Guest',
                    color: me.color,
                    colorLight: me.colorLight,
                  };
                  if (awarenessRef.current.getLocalState() === null) {
                    awarenessRef.current.setLocalState({ user: userState });
                  } else {
                    awarenessRef.current.setLocalStateField("user", userState);
                  }
                }
                setConnectedUsers(data.users);
              }
              break;

            case 'chat_message': {
              const isMe = String(data.user_id) === String(myUserId);
              setChatMessages(p => [...p, { ...data, timestamp: new Date(data.timestamp * 1000), isMe }]);
              break;
            }

            case 'voice_room_update':
              voiceRef.current?.setParticipants(data.participants || []);
              break;

            case 'voice_signal':
              voiceRef.current?.handleVoiceSignal(data.from_user, data.signal_data);
              break;

            case 'pong':
              if (lastPingRef.current && data.timestamp === lastPingRef.current) {
                latencyRef.current = Date.now() - lastPingRef.current;
              }
              break;
          }
        } catch (e) {
          console.error("WS Error", e);
        }
      };

      ws.onerror = (error) => {
        if (ws !== wsRef.current) return;
        console.error('WebSocket error:', error);
        setIsConnected(false);
      };

      ws.onclose = (event) => {
        handleSocketClosed(ws, event.code);
      };
    };

    connectRef.current = connect;

    // Initialize Y.Doc immediately, hydrate any persisted IndexedDB draft, then connect WebSocket
    const initialDoc = new Y.Doc();
    docCleanupRef.current = bindYDocInstance(initialDoc, { initialEpoch: null, initialUnsynced: false });

    const handleVisibilityOrPageHide = (event) => {
      if (
        event?.type === 'pagehide' ||
        event?.type === 'beforeunload' ||
        document.visibilityState === 'hidden'
      ) {
        if (hasUnsyncedEditsRef.current && ydocRef.current) {
          saveEmergencyLocalBackup(projectId, {
            state: Y.encodeStateAsUpdate(ydocRef.current),
            docEpoch: docEpochRef.current,
          });
          scheduleIdbSave(true, true);
        }
      }
    };

    const handleOnline = () => {
      if (!isUnmountingRef.current && wsRef.current?.readyState !== WebSocket.OPEN) {
        handleManualReconnect();
      }
    };

    const handleOffline = () => {
      if (isUnmountingRef.current) return;
      if (wsRef.current) {
        handleSocketClosed(wsRef.current, 1006);
      } else {
        if (reconnectTimerRef.current) {
          clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        setIsConnected(false);
        setConnectionStatus('reconnecting');
      }
    };

    window.addEventListener('pagehide', handleVisibilityOrPageHide);
    window.addEventListener('beforeunload', handleVisibilityOrPageHide);
    document.addEventListener('visibilitychange', handleVisibilityOrPageHide);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    (async () => {
      const persisted = await loadPersistedYDoc(projectId);
      if (isUnmountingRef.current) return;

      if (persisted && persisted.state && ydocRef.current) {
        try {
          Y.applyUpdate(ydocRef.current, persisted.state, 'idb');
          docEpochRef.current = persisted.docEpoch || null;
          hasUnsyncedEditsRef.current = Boolean(persisted.unsynced);
          refreshUnsentCount();
        } catch (err) {
          console.warn("Failed to hydrate persisted IndexedDB YDoc:", err);
        }
      }

      connect();
    })();

    return () => {
      isUnmountingRef.current = true;
      window.removeEventListener('pagehide', handleVisibilityOrPageHide);
      window.removeEventListener('beforeunload', handleVisibilityOrPageHide);
      document.removeEventListener('visibilitychange', handleVisibilityOrPageHide);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);

      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (pinger) {
        clearInterval(pinger);
        pinger = null;
      }
      if (idbSaveTimerRef.current) {
        clearTimeout(idbSaveTimerRef.current);
        idbSaveTimerRef.current = null;
      }

      // Persist any unsaved local work before unmounting
      if (hasUnsyncedEditsRef.current && ydocRef.current) {
        const encoded = Y.encodeStateAsUpdate(ydocRef.current);
        saveEmergencyLocalBackup(projectId, {
          state: encoded,
          docEpoch: docEpochRef.current,
        });
        savePersistedYDoc(projectId, {
          state: encoded,
          docEpoch: docEpochRef.current,
          unsynced: true,
        });
      } else {
        clearEmergencyLocalBackup(projectId);
      }
      flushUpdates();

      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }

      docCleanupRef.current?.();
      docCleanupRef.current = null;
      connectRef.current = null;
    };
  }, [groupId, projectId]);


  // ACTIONS
  // Undo/Redo (Global)
  useEffect(() => {
    const handleKey = (e) => {
      const isCtrlZ = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z';
      const isCtrlY = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y';

      if (isCtrlZ || isCtrlY) {
        if (e.target?.closest?.('[data-shell-input="true"]')) return;
        const isRedo = e.shiftKey || isCtrlY;

        // Check drawing mode first
        if (canvas.drawingMode !== 'none') {
          e.preventDefault();
          e.stopPropagation();
          if (isRedo) {
            canvas.redo();
          } else {
            canvas.undo();
          }
        }
        // Else Code Mirror Undo
        else {
          e.preventDefault();
          e.stopPropagation();
          if (isRedo) {
            codeUndoManagerRef.current?.redo();
          } else {
            codeUndoManagerRef.current?.undo();
          }
        }
      }
    };
    window.addEventListener('keydown', handleKey, { capture: true });
    return () => window.removeEventListener('keydown', handleKey, { capture: true });
  }, [canvas.drawingMode]);

  // Error Line Decoration
  useEffect(() => {
    if (runner.errorLine) editorViewRef.current?.dispatch({ effects: addErrorEffect.of(runner.errorLine) });
    else editorViewRef.current?.dispatch({ effects: removeErrorEffect.of() });
  }, [runner.errorLine]);

  const sendChat = () => {
    if (!chatInput.trim() || !wsRef.current) return;
    wsRef.current.send(JSON.stringify({ type: 'chat_message', message: chatInput.trim() }));
    setChatInput("");
  };

  const handleSaveName = async () => {
    if (tempName.trim() && tempName !== projectName) {
      try {
        await api.put(`/groups/${groupId}/projects/${projectId}/edit/`, { project_name: tempName });
        setProjectName(tempName);
      } catch (e) { console.error(e); }
    }
    setIsEditingName(false);
  };

  const handleDownload = (ext) => {
    if (!ytextRef.current) return;
    const content = ytextRef.current.toString();
    const filename = (projectName || 'main').replace(/[^a-z0-9]/gi, '_').toLowerCase() + ext;

    if (ext === '.py') saveAs(new Blob([content], { type: 'text/python' }), filename);
    else if (ext === '.txt') saveAs(new Blob([content], { type: 'text/plain' }), filename);
    else if (ext === '.pdf') {
      const doc = new jsPDF();
      doc.setFontSize(10);
      doc.text(doc.splitTextToSize(content, 180), 10, 10);
      doc.save(filename);
    } else if (ext === '.docx') {
      const doc = new Document({ sections: [{ children: content.split('\n').map(l => new Paragraph({ children: [new TextRun({ text: l, font: "Courier New" })] })) }] });
      Packer.toBlob(doc).then(b => saveAs(b, filename));
    }
  };

  // large code size warning (checks both plain text and encoded CRDT byte size against the 70 KB cap)
  useEffect(() => {
    const ydoc = ydocRef.current;
    const ytext = ytextRef.current;
    if (!ydoc || !ytext) return;

    const checkCodeSize = () => {
      const content = ytext.toString();
      const textBytes = new Blob([content]).size;
      const crdtBytes = getEffectiveYDocByteLength(ydoc, WARN_DOC_BYTES);
      const maxBytes = Math.max(textBytes, crdtBytes);

      if (maxBytes >= WARN_DOC_BYTES) {
        setShowSizeWarning(true);
      } else {
        setShowSizeWarning(false);
      }
      if (maxBytes <= MAX_DOC_BYTES) {
        setSizeLimitExceeded(false);
      }
    };

    const observer = () => checkCodeSize();
    ytext.observe(observer);
    ydoc.on('update', observer);
    checkCodeSize();

    return () => {
      ytext.unobserve(observer);
      ydoc.off('update', observer);
    };
  }, [isSynced, docRevision]);

  // RENDER CONTENT SLOTS
  const headerSlot = isEditingName ? (
    <>
      <input value={tempName} onChange={e => setTempName(e.target.value)} className="bg-gray-700 text-white px-2 py-1 rounded text-center w-full" />
      <button onClick={handleSaveName} className="p-1 text-green-400" title="Save Name"><Check className="h-4 w-4" /></button>
      <button onClick={() => setIsEditingName(false)} className="p-1 text-red-400" title="Cancel"><X className="h-4 w-4" /></button>
    </>
  ) : (
    <>
      <h2 className="text-lg font-medium text-white truncate">{projectName}</h2>
      <button onClick={() => { setTempName(projectName); setIsEditingName(true); }} className="p-1 text-gray-400 hover:text-gray-200" title="Rename Project"><Edit2 className="h-4 w-4" /></button>
      <button
        onClick={() => setShowShareModal(true)}
        className="p-1.5 ml-2 bg-blue-600/20 hover:bg-blue-600/40 text-blue-400 rounded-md transition-colors flex items-center gap-1.5"
        title="Share Project"
      >
        <Share2 className="h-3.5 w-3.5" />
        <span className="text-xs font-medium hidden sm:inline">Share</span>
      </button>
      {isGroupOwner && (
        <button
          type="button"
          onClick={() => handleOpenProTeaser('permissions')}
          className="px-2 py-1 ml-1 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 rounded-md transition-colors flex items-center gap-1.5 cursor-pointer"
          title="Permissions (Pro)"
        >
          <Shield className="h-3.5 w-3.5 text-indigo-300" />
          <span className="text-xs font-medium hidden sm:inline">Permissions</span>
          <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-indigo-500/30 text-indigo-200 leading-none">
            Pro
          </span>
        </button>
      )}
    </>
  );

  const connectionBanner = connectionStatus === 'reconnecting' ? (
    <div className="bg-amber-900/80 border-b border-amber-500/60 px-3 py-1.5 text-xs text-amber-100 flex items-center justify-between gap-2 flex-shrink-0">
      <span>
        Offline — reconnecting…{unsentCount > 0 ? ` ${unsentCount} unsaved change${unsentCount === 1 ? '' : 's'}` : ''} (attempt {reconnectAttempt}/{MAX_RECONNECT_ATTEMPTS}). Saved locally in this browser and will sync when the connection returns.
      </span>
      <button
        onClick={handleManualReconnect}
        className="px-2 py-0.5 rounded bg-amber-700 hover:bg-amber-600 text-white font-medium flex-shrink-0"
      >
        Retry now
      </button>
    </div>
  ) : connectionStatus === 'disconnected' ? (
    <div className="bg-red-900/80 border-b border-red-500/60 px-3 py-1.5 text-xs text-red-100 flex items-center justify-between gap-2 flex-shrink-0">
      <span>
        Connection lost{unsentCount > 0 ? ` (${unsentCount} unsaved change${unsentCount === 1 ? '' : 's'} saved locally in this browser)` : ''}. Auto-reconnect stopped.
      </span>
      <button
        onClick={handleManualReconnect}
        className="px-2.5 py-0.5 rounded bg-red-600 hover:bg-red-500 text-white font-medium flex-shrink-0"
      >
        Reconnect now
      </button>
    </div>
  ) : null;

  const editorSlot = (
    <div className="h-full flex flex-col relative">
      {connectionBanner}
      <div ref={canvas.containerRef} className="flex-1 min-h-0 relative overflow-hidden">
        {editorCrashed ? (
          <div className="flex-1 flex items-center justify-center bg-gray-900 h-full">
            <div className="flex flex-col items-center space-y-4 p-8 bg-gray-800 rounded-lg max-w-md">
              <div className="text-red-500 text-6xl">⚠️</div>
              <div className="text-center">
                <p className="text-red-400 font-bold text-xl mb-2">Editor Crashed</p>
                <p className="text-gray-300 mb-4">
                  The code editor encountered a sync error. Please refresh and connect again.
                </p>
                <button
                  onClick={() => window.location.reload()}
                  className="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition-colors"
                  title="Refresh Page"
                >
                  Refresh Page
                </button>
              </div>
            </div>
          </div>
        ) : isSynced && ytextRef.current && awarenessRef.current ? (
          <>
            <CodeMirror
              key={`${groupId}-${projectId}-${docRevision}`}
              height="100%"
              className="h-full text-sm"
              value={ytextRef.current.toString()}
              theme={pyTogetherEditorTheme}
              extensions={editorExtensions}
              onChange={handleEditorChange}
              onCreateEditor={handleCreateEditor}
              basicSetup={EDITOR_BASIC_SETUP}
            />
            <canvas
              ref={canvas.canvasRef}
              className="absolute top-0 left-0 z-10"
              style={{
                pointerEvents: canvas.drawingMode !== 'none' ? 'auto' : 'none',
                cursor: canvas.drawingMode !== 'none' ? 'crosshair' : 'default'
              }}
              onMouseDown={canvas.handlers.onMouseDown}
              onMouseMove={canvas.handlers.onMouseMove}
              onMouseUp={canvas.handlers.onMouseUp}
              onMouseLeave={canvas.handlers.onMouseLeave}
            />
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center bg-gray-900 h-full">
            <div className="flex flex-col items-center space-y-4">
              <div className="relative">
                <div className="w-16 h-16 border-4 border-gray-700 border-t-blue-500 rounded-full animate-spin"></div>
                <div className="absolute inset-0 flex items-center justify-center"><Wifi className="h-6 w-6 text-blue-500 animate-pulse" /></div>
              </div>
              <div className="text-center">
                <p className="text-gray-300 font-medium">Connecting to '{projectName}'...</p>
                <p className="text-gray-500 text-sm mt-1">Establishing secure connection</p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  const consoleHeaderSlot = (
    <div
      className="flex items-center bg-gray-900/70 p-0.5 rounded-md border border-gray-700/80 min-w-0"
      role="tablist"
      aria-label="Console and Shell tabs"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeConsoleTab === "console"}
        onClick={() => handleSelectConsoleTab("console")}
        className={`flex items-center gap-1 @[280px]:gap-1.5 px-1 @[250px]:px-1.5 @[280px]:px-2.5 py-1 rounded text-[11px] @[280px]:text-xs font-medium transition-colors cursor-pointer ${
          activeConsoleTab === "console"
            ? "bg-gray-700 text-white shadow-sm"
            : "text-gray-400 hover:text-gray-200"
        }`}
      >
        <span>Console</span>
        {runner.isRunning && (
          <span className="h-1.5 w-1.5 rounded-full bg-green-400 animate-pulse" />
        )}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeConsoleTab === "shell"}
        onClick={() => handleSelectConsoleTab("shell")}
        className={`flex items-center gap-1 @[280px]:gap-1.5 px-1 @[250px]:px-1.5 @[280px]:px-2.5 py-1 rounded text-[11px] @[280px]:text-xs font-medium transition-colors cursor-pointer ${
          activeConsoleTab === "shell"
            ? "bg-gray-700 text-white shadow-sm"
            : "text-gray-400 hover:text-gray-200"
        }`}
        title="Local interactive Python shell (IDLE semantics)"
      >
        <span>Shell</span>
        {shell.state.busy && (
          <span className="h-1.5 w-1.5 rounded-full bg-blue-400 animate-pulse" />
        )}
      </button>
    </div>
  );

  const consoleSlot = runner.consoleOutput.length === 0 ? (
    <div className="text-gray-500 italic">Console output will appear here...</div>
  ) : (
    runner.consoleOutput.map(e => (
      <ConsoleEntry key={e.id} entry={e} showTimestamp={showTimestamps} />
    ))
  );

  const shellSlot = (
    <ShellPane
      shell={shell}
      isLoading={runner.isLoading}
      isRunActive={executionOwner === "run" || runner.isRunning}
      isActive={activeConsoleTab === "shell"}
      indentSize={pyEditor.indentSize}
    />
  );

  const inputSlot = runner.waitingForInput && (
    <div className="border-t border-gray-700 bg-gray-800 p-3">
      <div className="flex items-center space-x-2">
        <input
          ref={runner.inputRef}
          onKeyDown={e => e.key === 'Enter' && (runner.submitInput(e.target.value), e.target.value = '')}
          className="flex-1 bg-gray-700 text-white px-3 py-2 rounded text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
          placeholder="Enter input..."
        />
        <button onClick={() => { if (runner.inputRef.current) runner.submitInput(runner.inputRef.current.value); }} className="p-2 bg-blue-600 hover:bg-blue-700 text-white rounded" title="Send Input"><Send className="h-4 w-4" /></button>
      </div>
      <div className="text-xs text-gray-400 mt-1">Press Enter to send input</div>
    </div>
  );

  const chatSlot = (
    <>
      {chatMessages.length === 0 ? (
        <div className="text-gray-500 italic text-xs">No messages yet.</div>
      ) : (
        chatMessages.map(msg => {
          let displayEmail = msg.user_email || msg.userEmail || msg.email;

          if (!displayEmail && connectedUsers.length > 0) {
            const uid = msg.user_id || msg.userId;
            const foundUser = connectedUsers.find(u => u.id == uid);
            if (foundUser) displayEmail = foundUser.email;
          }

          const displayName = msg.isMe ? 'You' : (displayEmail ? displayEmail.split('@')[0] : 'Anon');

          return (
            <div key={`${msg.timestamp.getTime()}-${msg.user_id || msg.userId}`} className="flex flex-col space-y-1">
              <div className="flex items-baseline space-x-2">
                <span className="text-xs font-semibold truncate max-w-[120px]" style={{ color: msg.color }} title={displayEmail}>
                  {displayName}
                </span>
                <span className="text-xs text-gray-500">{msg.timestamp.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' })}</span>
              </div>
              <div className="text-sm text-gray-200 break-words pl-2">{msg.message}</div>
            </div>
          )
        })
      )}
    </>
  );

  const chatInputSlot = (
    <div className="border-t border-gray-700 bg-gray-800 p-3 mt-auto">
      <div className="flex items-center space-x-2">
        <input value={chatInput} onChange={e => setChatInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && sendChat()} className="flex-1 bg-gray-700 text-white px-3 py-2 rounded text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" placeholder="Type a message..." maxLength={1000} />
        <button onClick={sendChat} disabled={!chatInput.trim()} className="p-2 bg-blue-600 hover:bg-blue-700 disabled:bg-gray-600 disabled:cursor-not-allowed text-white rounded transition-colors duration-200" title="Send Message"><Send className="h-4 w-4" /></button>
      </div>
    </div>
  );

  const voiceSlot = (
    <div className="flex items-center space-x-2">
      {!voice.inVoiceCall ? (
        <button onClick={voice.joinCall} className="flex items-center space-x-2 px-3 py-2 bg-gray-700 hover:bg-gray-600 rounded-lg transition-colors duration-200" title="Join Voice Chat">
          <Phone className="h-4 w-4 text-white" /> <span className="text-sm text-white">Voice Chat</span>
        </button>
      ) : (
        <div className="flex items-center space-x-2">
          <button onClick={voice.toggleMute} className={`p-2 rounded-lg transition-colors duration-200 ${voice.isMuted ? 'bg-red-600 hover:bg-red-700' : 'bg-gray-700 hover:bg-gray-600'}`} title={voice.isMuted ? 'Unmute' : 'Mute'}>
            {voice.isMuted ? <MicOff className="h-4 w-4 text-white" /> : <Mic className="h-4 w-4 text-white" />}
          </button>
          <button onClick={voice.leaveCall} className="flex items-center space-x-2 px-3 py-2 bg-red-600 hover:bg-red-700 rounded-lg transition-colors duration-200" title="Leave Voice Chat">
            <PhoneOff className="h-4 w-4 text-white" /> <span className="text-sm text-white">Leave</span>
          </button>
          {voice.participants.length > 0 && (
            <div className="flex items-center space-x-1 text-gray-400"><Phone className="h-3 w-3" /><span className="text-xs">{voice.participants.length}</span></div>
          )}
        </div>
      )}
    </div>
  );

  const drawingSlot = (
    <div className="flex items-center space-x-1 p-1 bg-gray-700 rounded-lg">
      <div className={`flex items-center space-x-1 ${!canvas.showDrawings ? 'opacity-40 pointer-events-none' : ''}`}>
        <input type="color" value={canvas.drawColor} onChange={e => canvas.setDrawColor(e.target.value)} className="w-9 h-9 p-1 bg-transparent border-none cursor-pointer hover:bg-gray-600 rounded transition-colors" title="Drawing Color" />
        <button onClick={() => canvas.setDrawingMode(m => m === 'draw' ? 'none' : 'draw')} className={`p-2 rounded ${canvas.drawingMode === 'draw' ? 'bg-blue-500 text-white' : 'hover:bg-gray-600'}`} title="Draw"><Pencil className="h-4 w-4" /></button>
        <button onClick={() => canvas.setDrawingMode(m => m === 'highlight' ? 'none' : 'highlight')} className={`p-2 rounded ${canvas.drawingMode === 'highlight' ? 'bg-blue-500 text-white' : 'hover:bg-gray-600'}`} title="Highlight"><Highlighter className="h-4 w-4" /></button>
        <button onClick={() => canvas.setDrawingMode(m => m === 'erase' ? 'none' : 'erase')} className={`p-2 rounded ${canvas.drawingMode === 'erase' ? 'bg-blue-500 text-white' : 'hover:bg-gray-600'}`} title="Erase"><Eraser className="h-4 w-4" /></button>
        <button onClick={() => window.confirm('Clear all drawings for everyone?') && canvas.clearDrawings()} className="p-2 hover:bg-red-500/50 rounded text-red-400" title="Clear All Drawings"><Trash2 className="h-4 w-4" /></button>
      </div>
      <button onClick={() => { if (canvas.showDrawings) canvas.setDrawingMode('none'); canvas.setShowDrawings(!canvas.showDrawings); }} className="p-2 hover:bg-gray-600 rounded" title={canvas.showDrawings ? 'Hide Drawings' : 'Show Drawings'}>{canvas.showDrawings ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}</button>
    </div>
  );

  const sizeWarningToast = showSizeWarning && (
    <div className="fixed bottom-20 right-6 z-50 bg-yellow-900/95 border-2 border-yellow-500 rounded-lg px-4 py-3 shadow-2xl max-w-md animate-slide-in">
      <div className="flex items-start space-x-3">
        <svg className="h-6 w-6 text-yellow-400 flex-shrink-0 mt-0.5" viewBox="0 0 20 20" fill="currentColor">
          <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
        </svg>
        <div className="flex-1">
          <p className="text-sm text-yellow-200 font-semibold mb-1">
            {sizeLimitExceeded ? '70 KB Size Limit Reached' : 'Code Size Warning'}
          </p>
          <p className="text-xs text-yellow-100">
            {sizeLimitExceeded
              ? 'Your project exceeded the 70 KB limit. Recent changes were not saved to the server—please trim your code or drawings to resume syncing.'
              : 'Your project is approaching the 70 KB limit. Changes beyond this point will not be saved.'}
          </p>
        </div>
        <button
          onClick={() => setShowSizeWarning(false)}
          className="flex-shrink-0 text-yellow-400 hover:text-yellow-300 transition-colors"
          title="Dismiss"
        >
          <X className="h-5 w-5" />
        </button>
      </div>
    </div>
  );

  const consoleProSlot = isGroupOwner ? (
    <button
      type="button"
      onClick={() => handleOpenProTeaser(activeConsoleTab === "shell" ? "shell_sync" : "sync")}
      className="mr-0.5 @[280px]:mr-1.5 p-0.5 @[260px]:p-1 @[280px]:px-2 @[280px]:py-0.5 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 rounded transition-colors flex items-center gap-1 @[330px]:gap-1.5 cursor-pointer"
      title={activeConsoleTab === "shell" ? "Sync Shell (Pro)" : "Sync Console (Pro)"}
    >
      <RefreshCw className="h-3 w-3 text-indigo-300 flex-shrink-0" />
      <span className="hidden @[330px]:inline text-xs font-medium">Sync</span>
      <span className="hidden @[280px]:inline px-1 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide bg-indigo-500/30 text-indigo-200 leading-none">
        Pro
      </span>
    </button>
  ) : null;

  return (
    <>
      {sizeWarningToast}
      <CodeLayout
        headerContent={headerSlot}
        editorContent={editorSlot}
        consoleHeaderContent={consoleHeaderSlot}
        consoleContent={consoleSlot}
        shellContent={shellSlot}
        isShellActive={activeConsoleTab === "shell"}
        consoleProControl={consoleProSlot}
        onClearConsole={activeConsoleTab === "shell" ? shell.clear : runner.clearConsole}
        clearButtonTitle={activeConsoleTab === "shell" ? "Clear Shell" : "Clear Console"}
        showTimestamps={showTimestamps}
        onToggleTimestamps={activeConsoleTab === "console" ? () => setShowTimestamps(s => !s) : undefined}
        chatContent={chatSlot}
        chatMessageCount={chatMessages.length}
        chatInputContent={chatInputSlot}
        plotContent={runner.displayMode ? <DisplayPane runner={displayRunner} /> : null}
        displayTitle={getDisplayTitle(runner.displayMode)}
        onClearPlot={() => {
          if (runner.isRunning || shell.state.busy) runner.sendUiEvent({ type: 'quit' });
          runner.clearDisplay();
        }}
        inputContent={activeConsoleTab === "console" ? inputSlot : null}
        voiceControls={voiceSlot}
        drawingControls={drawingSlot}

        onBack={() => {
          isUnmountingRef.current = true;
          if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
          }
          if (runner.isRunning) { runner.stopCode(); }
          if (shell.state.busy) { shell.stop(); }
          voiceRef.current?.leaveCall();
          navigate('/home');
        }}
        isConnected={isConnected}
        connectionText={connectionStatus === 'connected' ? 'Connected' : connectionStatus === 'reconnecting' ? 'Reconnecting...' : 'Offline'}
        connectedUsers={connectedUsers}

        isLoading={runner.isLoading}
        isRunning={runner.isRunning}
        isRunDisabled={executionOwner === "shell" || shell.state.busy}
        runDisabledTitle="Wait for shell command to finish"
        onRun={handleRun}
        onStop={runner.stopCode}
        onDownloadOption={handleDownload}
        indentSize={pyEditor.indentSize}
        onToggleIndent={pyEditor.toggleIndentSize}
        onFormatCode={pyEditor.formatCurrentCode}
        isFormatting={pyEditor.isFormatting}
        formatNotice={pyEditor.formatNotice}
      />

      <ShareModal
        isOpen={showShareModal}
        onClose={() => setShowShareModal(false)}
        project={{ id: projectId }}
        group={{ id: groupId }}
      />

      <ProTeaserModal
        feature={proTeaserFeature}
        isOpen={Boolean(proTeaserFeature)}
        onClose={() => setProTeaserFeature(null)}
        alreadySignedUp={proWaitlistSignedUp}
      />

      {pendingDeletion && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50">
          <div className="bg-gray-800 p-6 rounded-lg max-w-sm w-full border border-gray-700 shadow-2xl">
            <h3 className="text-xl font-bold text-white mb-2">Large Deletion Detected</h3>
            <p className="text-gray-300 mb-2 text-sm">
              You are about to delete a large amount of code. Are you sure you want to proceed?
            </p>
            <p className="text-gray-400 mb-4 text-xs italic">
              Note: You can still press Ctrl+Z to undo this, but exiting the page means you won't be able to undo this anymore.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setPendingDeletion(null)}
                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 text-white rounded text-sm transition-colors"
                title="Cancel Deletion"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  if (editorViewRef.current) {
                    editorViewRef.current.dispatch({
                      changes: pendingDeletion.changes,
                      annotations: Transaction.userEvent.of("confirmed_large_deletion")
                    });
                  }
                  setPendingDeletion(null);
                }}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded text-sm transition-colors font-medium"
                title="Confirm Deletion"
              >
                Delete Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}