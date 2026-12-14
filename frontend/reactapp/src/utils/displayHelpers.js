const DISPLAY_TITLES = {
  image: "Plot",
  pygame: "Pygame",
  turtle: "Turtle",
  tkinter: "Tkinter",
};

export function getDisplayTitle(displayMode) {
  return DISPLAY_TITLES[displayMode] || "Display";
}
