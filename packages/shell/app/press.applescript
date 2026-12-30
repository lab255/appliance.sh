-- For both.test.mjs: presses the first button or link in the front window of a
-- program whose name begins as given. Prints "pressed", or what there is.
--
--   osascript press.applescript <process> <name>
on run {itsNumber, wanted}
	set seen to {}
	tell application "System Events"
		set theProgram to first process whose unix id is (itsNumber as integer)
		repeat with anElement in (entire contents of window 1 of theProgram)
			try
				set theRole to role of anElement
				if theRole is in {"AXButton", "AXLink", "AXStaticText"} then
					set theNames to {}
					repeat with anAttribute in {"AXTitle", "AXDescription", "AXHelp", "AXValue"}
						try
							set found to value of attribute (contents of anAttribute) of anElement
							if class of found is text and found is not "" then set end of theNames to found
						end try
					end repeat
					set end of seen to theRole & ": " & (theNames as text)
					if theRole is not "AXStaticText" then
						repeat with aName in theNames
							if (contents of aName) starts with wanted then
								perform action "AXPress" of anElement
								return "pressed"
							end if
						end repeat
					end if
				end if
			end try
		end repeat
	end tell
	set AppleScript's text item delimiters to linefeed
	return seen as text
end run
