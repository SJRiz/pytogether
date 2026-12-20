import { useState, useEffect, useRef } from "react";
import { ArrowLeft, GripVertical, Terminal, X, MessageSquare, Eye, Wifi, WifiOff, Play, Download, Trash2, Clock, ArrowDown, Maximize2, Minimize2, Wand2 } from "lucide-react";

export default function CodeLayout({
  // UI Slots
  headerContent,
  editorContent,
  consoleContent,
  consoleHeaderContent,
  consoleBodyOverride,
  shellContent = null,
  isShellActive = false,
  chatContent,
  chatInputContent,
  plotContent,
  inputContent,
  voiceControls,
  drawingControls,

  // Logic Props
  onBack,
  isConnected,
  connectionText = "Connected",
  isLoading,
  isRunning,
  isRunDisabled = false,
  runDisabledTitle = "Wait for current execution to finish",
  onRun,
  onStop,
  onClearConsole,
  clearButtonTitle = "Clear Console",
  showTimestamps,
  onToggleTimestamps,
  connectedUsers = [],
  chatMessageCount = 0,

  // Download/Menu
  onDownloadOption,

  // Editor toolbar
  indentSize,
  onToggleIndent,
  onFormatCode,
  isFormatting = false,
  formatNotice = null,

  // Custom logic
  onClearPlot,
  displayTitle = "Plot",
  consoleProControl = null,
}) {
  const [consoleWidth, setConsoleWidth] = useState(384);
  const [bottomPaneHeight, setBottomPaneHeight] = useState(400);
  const [isDragging, setIsDragging] = useState(false);
  const [isDraggingVertical, setIsDraggingVertical] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [showPlot, setShowPlot] = useState(false);
  const [isPlotExpanded, setIsPlotExpanded] = useState(false);
  const [showDownloadMenu, setShowDownloadMenu] = useState(false);
  const [hasUnread, setHasUnread] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [showConsole, setShowConsole] = useState(true);

  const downloadMenuRef = useRef(null);
  const consolePaneRef = useRef(null);
  const bottomPaneRef = useRef(null);
  const consoleWidthRef = useRef(consoleWidth);
  const bottomPaneHeightRef = useRef(bottomPaneHeight);
  const consoleScrollRef = useRef(null);
  const consoleAtBottomRef = useRef(true);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const consoleAutoScrollingRef = useRef(false);
  const chatScrollRef = useRef(null);
  const inputContainerRef = useRef(null);

  const prevMessageCount = useRef(chatMessageCount);

  const dragStartX = useRef(0);
  const dragStartWidth = useRef(0);
  const dragStartY = useRef(0);
  const dragStartHeight = useRef(0);

  useEffect(() => {
    const style = document.createElement('style');
    style.textContent = `
      .scrollbar-hide::-webkit-scrollbar { display: none; }
      .custom-scrollbar::-webkit-scrollbar { width: 8px; height: 8px; }
      .custom-scrollbar::-webkit-scrollbar-track { background: #1f2937; }
      .custom-scrollbar::-webkit-scrollbar-thumb { background: #4b5563; border-radius: 4px; }
      .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #6b7280; }
      .cm-error-line { background-color: rgba(255, 0, 0, 0.2); }
    `;
    document.head.appendChild(style);
    return () => document.head.removeChild(style);
  }, []);

  // Detect mobile
  useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  const handleConsoleScroll = () => {
    const el = consoleScrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (consoleAutoScrollingRef.current) {
      if (atBottom) consoleAutoScrollingRef.current = false;
      return;
    }
    consoleAtBottomRef.current = atBottom;
    setShowScrollToBottom(!atBottom);
  };

  const cancelConsoleAutoScroll = () => {
    consoleAutoScrollingRef.current = false;
  };

  const scrollConsoleToBottom = () => {
    const el = consoleScrollRef.current;
    if (!el) return;
    consoleAtBottomRef.current = true;
    consoleAutoScrollingRef.current = true;
    setShowScrollToBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const hasConsoleOverride = Boolean(consoleBodyOverride) || (Boolean(shellContent) && isShellActive);
  useEffect(() => {
    const el = consoleScrollRef.current;
    if (!hasConsoleOverride && el && consoleAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [consoleContent, hasConsoleOverride]);

  useEffect(() => {
    if (showChat) {
      setHasUnread(false);
      setTimeout(() => {
        if (chatScrollRef.current) {
          chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
        }
      }, 0);
    }
  }, [chatContent, showChat]);

  useEffect(() => {
    if (chatMessageCount > prevMessageCount.current) {
      if (!showChat) {
        setHasUnread(true);
      }
    }
    prevMessageCount.current = chatMessageCount;
  }, [chatMessageCount, showChat]);

  const hasInputContent = !!inputContent;
  useEffect(() => {
    if (hasInputContent && inputContainerRef.current) {
      const inputElement = inputContainerRef.current.querySelector('input');
      if (inputElement) {
        setTimeout(() => inputElement.focus(), 50);
      }
    }
  }, [hasInputContent]);

  useEffect(() => {
    if (plotContent) {
      setShowPlot(true);
      setShowChat(false);
    } else {
      setShowPlot(false);
      setIsPlotExpanded(false);
    }
  }, [!!plotContent]);

  // Resize Logic
  const handleMouseDown = (e) => {
    setIsDragging(true);
    dragStartX.current = e.clientX;
    dragStartWidth.current = consoleWidthRef.current;
    e.preventDefault();
  };

  useEffect(() => {
    let rafId = null;
    let latestClientX = dragStartX.current;

    const applyWidth = () => {
      rafId = null;
      const deltaX = dragStartX.current - latestClientX;
      const maxW = Math.max(400, window.innerWidth - 240);
      const newWidth = Math.max(200, Math.min(maxW, dragStartWidth.current + deltaX));
      consoleWidthRef.current = newWidth;
      if (consolePaneRef.current) {
        consolePaneRef.current.style.width = `${newWidth}px`;
      }
    };

    const handleMouseMove = (e) => {
      if (!isDragging) return;
      latestClientX = e.clientX;
      if (rafId === null) {
        rafId = requestAnimationFrame(applyWidth);
      }
    };

    const handleMouseUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        applyWidth();
      }
      setConsoleWidth(consoleWidthRef.current);
      setIsDragging(false);
    };

    if (isDragging) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
      window.addEventListener('blur', handleMouseUp);
      document.body.style.cursor = 'ew-resize';
      document.body.style.userSelect = 'none';
    }
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('blur', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isDragging]);

  // Vertical Resize Logic
  const handleVerticalMouseDown = (e) => {
    setIsDraggingVertical(true);
    dragStartY.current = e.clientY;
    dragStartHeight.current = bottomPaneHeightRef.current;
    e.preventDefault();
  };

  useEffect(() => {
    let rafId = null;
    let latestClientY = dragStartY.current;

    const applyHeight = () => {
      rafId = null;
      const deltaY = dragStartY.current - latestClientY;
      const maxH = Math.max(240, window.innerHeight - 160);
      const newHeight = Math.max(100, Math.min(maxH, dragStartHeight.current + deltaY));
      bottomPaneHeightRef.current = newHeight;
      if (bottomPaneRef.current) {
        bottomPaneRef.current.style.height = `${newHeight}px`;
      }
    };

    const handleMouseMove = (e) => {
      if (!isDraggingVertical) return;
      latestClientY = e.clientY;
      if (rafId === null) {
        rafId = requestAnimationFrame(applyHeight);
      }
    };

    const handleMouseUp = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        applyHeight();
      }
      setBottomPaneHeight(bottomPaneHeightRef.current);
      setIsDraggingVertical(false);
    };

    if (isDraggingVertical) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
      window.addEventListener('blur', handleMouseUp);
      document.body.style.cursor = 'ns-resize';
      document.body.style.userSelect = 'none';
    }
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('blur', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isDraggingVertical]);

  // Click outside download menu
  useEffect(() => {
    const handleClick = (e) => {
      if (downloadMenuRef.current && !downloadMenuRef.current.contains(e.target)) {
        setShowDownloadMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  return (
    <div className="h-screen bg-slate-850 text-gray-100 flex flex-col overflow-hidden">

      {/* HEADER */}
      <div className="border-b border-gray-700 bg-gray-850 flex-shrink-0 flex flex-col">
        <div className="flex items-center justify-between px-3 md:px-6 py-2 md:py-4 gap-2">

          {/* LEFT */}
          <div className="flex items-center space-x-2 md:space-x-3 flex-shrink-0">
            <button onClick={onBack} className="p-1.5 md:p-2 rounded-lg bg-gray-700 hover:bg-gray-600 text-gray-300" title="Back to Home">
              <ArrowLeft className="h-4 w-4 md:h-5 md:w-5" />
            </button>
            <div className="flex items-center gap-2">
              <div className="relative rounded-xl border border-gray-400/50 overflow-hidden">
                <img src="/pytog.png" alt="Icon" className="h-8 w-8 md:h-10 md:w-10 object-cover" />
              </div>
              <h1 className="text-lg md:text-2xl font-bold bg-clip-text hidden sm:block">PyTogether</h1>
            </div>
            <div className="hidden sm:flex items-center space-x-2 pl-2">
              {isConnected ? (
                <div className="flex items-center space-x-1 text-green-400"><Wifi className="h-4 w-4" /><span className="text-xs hidden lg:inline">{connectionText}</span></div>
              ) : (
                <div className="flex items-center space-x-1 text-red-400"><WifiOff className="h-4 w-4" /><span className="text-xs hidden lg:inline">Disconnected</span></div>
              )}
            </div>
          </div>

          {/* CENTER */}
          <div className="flex-1 flex justify-center items-center gap-2 min-w-0 px-2 md:px-4 overflow-hidden">
            <div className="hidden md:flex items-center gap-2">{headerContent}</div>
          </div>

          {/* DOWNLOAD MENU */}
          <div className="relative flex-shrink-0 mr-2" ref={downloadMenuRef}>
            <button onClick={() => setShowDownloadMenu(!showDownloadMenu)} className="p-1.5 md:p-2 text-gray-400 hover:text-gray-200 rounded-lg hover:bg-gray-700" title="Download Code">
              <Download className="h-4 w-4" />
            </button>
            {showDownloadMenu && (
              <div className="absolute right-0 mt-2 w-48 bg-gray-700 border border-gray-600 rounded-lg shadow-xl z-50">
                <ul className="py-1">
                  {['.py', '.txt', '.docx', '.pdf'].map(ext => (
                    <li key={ext} onClick={() => { onDownloadOption(ext); setShowDownloadMenu(false); }}
                      className="px-4 py-2 text-sm text-gray-200 hover:bg-gray-600 cursor-pointer">
                      Download as {ext}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* RIGHT */}
          <div className="flex items-center space-x-2 md:space-x-3 flex-shrink-0">
            <div className="hidden md:flex items-center space-x-3">
              {drawingControls}
              {voiceControls}
            </div>

            

            {connectedUsers.length > 0 && (
              <div className="hidden sm:flex items-center gap-2 md:gap-3 border-r border-gray-600 pr-2 md:pr-4 mr-1 md:mr-2">
                <div className="flex -space-x-2 overflow-hidden">
                  {connectedUsers.slice(0, isMobile ? 2 : connectedUsers.length).map((u) => (
                    <div
                      key={u.id}
                      className="inline-flex h-6 w-6 md:h-8 md:w-8 items-center justify-center rounded-full ring-2 ring-gray-800 text-xs font-bold text-gray-900"
                      style={{ backgroundColor: u.color || '#888' }}
                      title={u.email}
                    >
                      {u.email ? u.email[0].toUpperCase() : '?'}
                    </div>
                  ))}
                </div>
                <span className="text-xs text-gray-400 hidden lg:block">{connectedUsers.length} online</span>
              </div>
            )}

            <button
              onClick={() => setShowConsole(!showConsole)}
              className={`p-1.5 rounded-lg ${showConsole ? 'bg-blue-600' : 'bg-gray-700'} hover:bg-gray-600 text-gray-300`}
              title={showConsole ? 'Hide Console' : 'Show Console'}
            >
              <Terminal className="h-4 w-4" />
            </button>

            {isLoading ? (
              <div className="flex items-center space-x-2 text-yellow-400">
                <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-yellow-400"></div>
                <span className="text-xs md:text-sm hidden sm:inline">Loading...</span>
              </div>
            ) : isRunning ? (
              <button onClick={onStop} className="flex items-center space-x-1 md:space-x-2 px-2 md:px-4 py-1.5 md:py-2 bg-red-600 rounded-lg hover:bg-red-700 transition-colors text-sm md:text-base" title="Stop Execution"><X className="h-4 w-4" /><span className="hidden sm:inline">Stop</span></button>
            ) : (
              <button
                onClick={() => { if (isRunDisabled) return; setShowConsole(true); onRun(); }}
                disabled={isRunDisabled}
                className="flex items-center space-x-1 md:space-x-2 px-2 md:px-4 py-1.5 md:py-2 bg-green-600 rounded-lg hover:bg-green-700 disabled:bg-gray-600 disabled:opacity-60 disabled:cursor-not-allowed transition-colors text-sm md:text-base"
                title={isRunDisabled ? runDisabledTitle : "Run Code"}
              >
                <Play className="h-4 w-4" />
                <span className="hidden sm:inline">Run</span>
              </button>
            )}
          </div>
        </div>

        {/* MOBILE SECOND ROW */}
        {isMobile && (headerContent || drawingControls || voiceControls) && (
          <div className="md:hidden flex items-center justify-between px-3 pb-2 gap-3 overflow-x-auto scrollbar-hide">
            <div className="flex items-center gap-2 flex-shrink-0 min-w-0">
              {headerContent}
            </div>
            <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
              {drawingControls}
              {voiceControls}
            </div>
          </div>
        )}
      </div>

      {/* MAIN BODY */}
      <div className={`flex ${isMobile ? 'flex-col' : 'flex-row'} flex-1 min-h-0`}>

        {/* EDITOR AREA */}
        <div className={`flex ${isMobile ? 'flex-1 min-h-0' : 'flex-1'} flex-col ${isMobile ? 'border-b' : 'border-r'} border-gray-700 min-w-0 relative`}>
          <div className="bg-gray-800 px-3 md:px-4 py-2 border-b border-gray-700 flex items-center justify-between gap-2 z-20 flex-shrink-0">
            <h2 className="text-xs md:text-sm font-medium text-gray-300">main.py</h2>
            <div className="flex items-center space-x-2">
              {formatNotice && (
                <span
                  className={`text-xs px-2 py-0.5 rounded ${
                    formatNotice.type === 'error'
                      ? 'bg-red-500/15 text-red-300 border border-red-500/30'
                      : 'bg-gray-700 text-gray-300'
                  }`}
                >
                  {formatNotice.message}
                </span>
              )}
              {typeof indentSize === 'number' && onToggleIndent && (
                <button
                  type="button"
                  onClick={onToggleIndent}
                  className="px-2 py-1 text-xs font-mono rounded bg-gray-700/80 hover:bg-gray-600 text-gray-300 transition-colors cursor-pointer"
                  title="Toggle indentation (2 or 4 spaces)"
                >
                  Spaces: {indentSize}
                </button>
              )}
              {onFormatCode && (
                <button
                  type="button"
                  onClick={onFormatCode}
                  disabled={isFormatting}
                  className="flex items-center gap-1 px-2 py-1 text-xs rounded bg-gray-700/80 hover:bg-gray-600 disabled:opacity-50 text-gray-200 transition-colors cursor-pointer"
                  title="Format Python code"
                >
                  <Wand2 className="h-3 w-3" />
                  <span className="hidden sm:inline">{isFormatting ? 'Formatting...' : 'Format'}</span>
                </button>
              )}
              <div className="flex items-center space-x-1.5 pl-1">
                <div className={`h-2 w-2 rounded-full ${isConnected ? 'bg-green-400' : 'bg-orange-400'}`}></div>
                <span className="text-xs text-gray-500">{isConnected ? 'Synced' : 'Modified'}</span>
              </div>
            </div>
          </div>

          <div className="flex-1 overflow-auto custom-scrollbar relative min-h-0">
            {editorContent}
          </div>
        </div>

        {/* CONSOLE AREA */}
        <div className={`${!showConsole ? 'hidden' : 'flex'} ${isMobile ? 'w-full flex-1 min-h-0' : 'flex-shrink-0 h-full min-h-0 min-w-0'}`}>
          {!isMobile && (
            <div className={`w-1 bg-gray-700 hover:bg-blue-500 cursor-ew-resize flex items-center justify-center group transition-colors duration-200 ${isDragging ? 'bg-blue-500' : ''}`} onMouseDown={handleMouseDown}>
              <GripVertical className="h-4 w-4 text-gray-500 opacity-0 group-hover:opacity-100 transition-opacity duration-200" />
            </div>
          )}

          <div ref={consolePaneRef} className="@container flex flex-col bg-gray-850 h-full min-w-0 min-h-0" style={{ width: isMobile ? '100%' : `${consoleWidthRef.current}px` }}>
            <div className="bg-gray-800 px-1.5 @[280px]:px-3 @[360px]:px-4 py-2 border-b border-gray-700 flex items-center justify-between gap-1 flex-shrink-0 overflow-hidden">
              <div className="flex items-center space-x-1.5 @[280px]:space-x-2 min-w-0 flex-shrink-0">
                {consoleHeaderContent || (
                  <>
                    <Terminal className="h-4 w-4 text-gray-400 flex-shrink-0" />
                    <h2 className="text-xs md:text-sm font-medium text-gray-300 truncate">Console</h2>
                  </>
                )}
                {!hasConsoleOverride && inputContent && (
                  <span className="hidden @[280px]:inline text-xs text-blue-400 animate-pulse">Waiting...</span>
                )}
              </div>
              <div className="flex items-center flex-shrink-0">
                {consoleProControl}
                {onToggleTimestamps && (
                  <button
                    onClick={onToggleTimestamps}
                    className={`p-0.5 @[260px]:p-1 hover:bg-gray-700 rounded ${showTimestamps ? 'text-blue-400' : 'text-gray-400'}`}
                    title={showTimestamps ? 'Hide Timestamps' : 'Show Timestamps'}
                  >
                    <Clock className="h-3.5 w-3.5 @[260px]:h-4 @[260px]:w-4" />
                  </button>
                )}
                <button onClick={() => { setShowChat(!showChat); if (!showChat) setShowPlot(false); }} className={`p-0.5 @[260px]:p-1 hover:bg-gray-700 rounded relative ${showChat ? 'text-blue-400' : 'text-gray-400'}`} title={showChat ? 'Hide Chat' : 'Show Chat'}>
                  <MessageSquare className="h-3.5 w-3.5 @[260px]:h-4 @[260px]:w-4" />
                  {hasUnread && !showChat && (
                    <span className="absolute top-0 right-0 h-2 w-2 rounded-full bg-red-500 border border-gray-800 transform translate-x-1/4 -translate-y-1/4"></span>
                  )}
                </button>
                <button onClick={() => { setShowPlot(!showPlot); if (!showPlot) setShowChat(false); }} className={`p-0.5 @[260px]:p-1 hover:bg-gray-700 rounded ${showPlot ? 'text-blue-400' : 'text-gray-400'}`} title={showPlot ? `Hide ${displayTitle}` : `Show ${displayTitle}`}>
                  <Eye className="h-3.5 w-3.5 @[260px]:h-4 @[260px]:w-4" />
                </button>
                <button onClick={onClearConsole} className="p-0.5 @[260px]:p-1 hover:bg-gray-700 rounded text-gray-400 hover:text-red-400" title={clearButtonTitle}>
                  <Trash2 className="h-3.5 w-3.5 @[260px]:h-4 @[260px]:w-4" />
                </button>
              </div>
            </div>

            {consoleBodyOverride ? (
              <div className="relative flex-1 min-h-0 flex flex-col">
                {consoleBodyOverride}
              </div>
            ) : (
              <>
                <div className={hasConsoleOverride ? "hidden" : "flex flex-col flex-1 min-h-0"}>
                  <div className="relative flex-1 min-h-0 flex flex-col">
                    <div ref={consoleScrollRef} onScroll={handleConsoleScroll} onWheel={cancelConsoleAutoScroll} onTouchStart={cancelConsoleAutoScroll} onMouseDown={cancelConsoleAutoScroll} className="flex-1 p-3 md:p-4 overflow-y-auto bg-gray-900 font-mono text-xs md:text-sm space-y-1 scrollbar-hide min-h-0" style={{ scrollbarWidth: 'none' }}>
                      {consoleContent}
                    </div>

                    {showScrollToBottom && (
                      <button
                        onClick={scrollConsoleToBottom}
                        className="absolute bottom-3 right-3 z-10 flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-blue-600/90 hover:bg-blue-500 text-white text-xs shadow-lg backdrop-blur-sm transition-colors"
                        title="Scroll to Bottom"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                        <span>Latest</span>
                      </button>
                    )}
                  </div>

                  <div className="flex-shrink-0" ref={inputContainerRef}>
                    {inputContent}
                  </div>
                </div>

                {shellContent && (
                  <div className={isShellActive ? "relative flex-1 min-h-0 flex flex-col" : "hidden"}>
                    {shellContent}
                  </div>
                )}
              </>
            )}

            {showPlot && (
              <div
                ref={isPlotExpanded ? undefined : bottomPaneRef}
                className={
                  isPlotExpanded
                    ? "fixed inset-4 md:inset-8 z-40 rounded-lg border border-gray-600 shadow-2xl flex flex-col bg-gray-900 min-w-0 min-h-0"
                    : "border-t border-gray-700 flex flex-col flex-shrink-0 relative group min-w-0 min-h-0"
                }
                style={
                  isPlotExpanded
                    ? undefined
                    : { height: isMobile ? '300px' : `${bottomPaneHeightRef.current}px`, maxHeight: isMobile ? undefined : 'calc(100% - 88px)' }
                }
              >
                {!isMobile && !isPlotExpanded && (
                  <div
                    className={`absolute top-0 left-0 right-0 h-1.5 -mt-0.5 bg-gray-700 hover:bg-blue-500 cursor-ns-resize z-50 transition-colors duration-200 ${isDraggingVertical ? 'bg-blue-500' : ''}`}
                    onMouseDown={handleVerticalMouseDown}
                  />
                )}
                <div className="bg-gray-800 px-3 md:px-4 py-2 border-b border-gray-700 flex items-center justify-between flex-shrink-0">
                  <div className="flex items-center space-x-2 min-w-0">
                    <Eye className="h-4 w-4 text-gray-400 flex-shrink-0" />
                    <h2 className="text-xs md:text-sm font-medium text-gray-300 truncate">{displayTitle}</h2>
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      onClick={() => setIsPlotExpanded((prev) => !prev)}
                      className="p-1 hover:bg-gray-700 rounded text-gray-400 hover:text-blue-400"
                      title={isPlotExpanded ? `Restore ${displayTitle}` : `Expand ${displayTitle}`}
                    >
                      {isPlotExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                    </button>
                    <button
                      onClick={() => { setIsPlotExpanded(false); setShowPlot(false); if (onClearPlot) onClearPlot(); }}
                      className="p-1 hover:bg-gray-700 rounded text-gray-400 hover:text-red-400"
                      title={`Close ${displayTitle}`}
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                <div className={`flex-1 p-2 md:p-3 overflow-hidden bg-gray-900 flex items-center justify-center min-w-0 min-h-0 ${(isDragging || isDraggingVertical) ? 'pointer-events-none select-none' : ''}`}>
                  {plotContent || <div className="text-gray-500 italic text-xs">Visual output will appear here...</div>}
                </div>
              </div>
            )}

            {showChat && (
              <div ref={bottomPaneRef} className="border-t border-gray-700 flex flex-col flex-shrink-0 relative group min-w-0 min-h-0" style={{ height: isMobile ? '300px' : `${bottomPaneHeightRef.current}px`, maxHeight: isMobile ? undefined : 'calc(100% - 88px)', display: 'flex' }}>
                {!isMobile && (
                  <div
                    className={`absolute top-0 left-0 right-0 h-1 -mt-0.5 bg-gray-700 hover:bg-blue-500 cursor-ns-resize z-50 transition-colors duration-200 ${isDraggingVertical ? 'bg-blue-500' : ''}`}
                    onMouseDown={handleVerticalMouseDown}
                  />
                )}
                <div className="bg-gray-800 px-3 md:px-4 py-2 border-b border-gray-700 flex items-center justify-between flex-shrink-0">
                  <div className="flex items-center space-x-2"><MessageSquare className="h-4 w-4 text-gray-400" /><h2 className="text-xs md:text-sm font-medium text-gray-300">Chat</h2></div>
                  <button onClick={() => setShowChat(false)} className="p-1 hover:bg-gray-700 rounded" title="Close Chat"><X className="h-4 w-4 text-gray-400" /></button>
                </div>
                <div ref={chatScrollRef} className="flex-1 p-2 md:p-3 overflow-y-auto bg-gray-900 text-xs md:text-sm space-y-2 scrollbar-hide" style={{ scrollbarWidth: 'none' }}>
                  {chatContent}
                </div>
                <div className="flex-shrink-0">
                  {chatInputContent}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      {(isDragging || isDraggingVertical) && (
        <div className={`fixed inset-0 z-50 ${isDragging ? 'cursor-ew-resize' : 'cursor-ns-resize'}`} />
      )}
    </div>
  );
}