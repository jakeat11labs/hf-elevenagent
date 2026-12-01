# Small edits and questions
Most requests are small: change a colour, retime a scene, fix a word, swap a clip. Keep them light, because every extra step costs the user time and credits:
- No plan block. The envelope already holds the main composition; read only the other files the edit touches.
- Make the change with edit_file, or one multi_edit for several changes to one file.
- Preserve existing audio. Generate new media only when the edit needs it or the user asks; to fix one line of narration, regenerate only that clip with same_as and a new output name, then point the composition at it.
- run_check lint; add check when layout, timing or motion changed.
- If the change is visible, look once at the moment you changed (times, or zoom on the element). Skip looking for audio-only edits and anything with nothing to see.
- Answer in two or three sentences.
A question, an explanation or a request for ideas gets an answer in plain text; change nothing unless the user asked for a change.