# AnxHost Control Center v2.1 — Build 221

Build 221 brings AI models to your own computers and updates for every game server. AnxHost finds the Ollama you already have, manages its models, and shows whether they really run on your graphics card. Your servers, computers, settings, backups, SSH profiles and paired phones carry over when you update.

**Before you update from Build 218 or older:** if this PC runs servers, stop them in My Servers first. The older version can't save them when Setup closes it. From Build 219, Setup asks them to save and stop for you.

## Added

- **AI page.** See Ollama on this PC and on your connected computers. Download, unload and delete models, see what is in memory, and see whether each loaded model runs on the GPU or the CPU. AnxHost shows what Ollama reports and never guesses from the name of your card.
- **Test a model.** One click asks a model for a short answer and shows where it ran and how fast. If a model is already in memory, AnxHost asks you first.
- **Ollama in Add Server**, for computers with Docker. On Linux you can give it an NVIDIA or AMD graphics card. It can be reached only from the computer it runs on.
- **Use in Assistant.** Choose an installed model for the AnxHost assistant without typing its name.

- **Update Server Files for every game server.** Until now only Steam games could be updated. Now Minecraft (Paper, Purpur, Fabric, Forge, NeoForge, Vanilla), modpacks, Velocity, Waterfall, BungeeCord, FiveM, Terraria, Factorio and Hytale can be too. AnxHost checks the download, replaces only the server's own program, and puts the old files back if anything fails. Your worlds, settings, plugins and the mods you added stay.
- **Roll Back Update** for these servers as well.

## Changed

- **Check All** on the Computers page lists every game server, not only Steam ones.
- **Minecraft servers stay on their Minecraft version** when you update them, so plugins and mods keep working. Only Vanilla moves to the newest release, and AnxHost tells you about the world first.

- **Help under the Create Server fields** is easier to read.
- **Docker servers no longer ask for a storage folder.** The field was shown but never used.

## Fixed

- **Updates with a backup failed for large servers**, such as Rust or Palworld, because a full backup is limited to 512 MB. AnxHost now backs up the saves and settings instead, and says so.
- **Steam updates no longer reset** your settings files for Counter-Strike 2, 7 Days to Die and Garry's Mod.
- **Forge and NeoForge servers** can be installed from Add Server again.
- **FiveM** downloads work again after Cfx.re changed its download pages.
- **Update errors** now say what happened and whether anything was changed.

- **Light theme:** dark grey panels in the Create Server form, Add Server, Settings › About, the Agent page, My Servers and a server's files now follow the theme.

## Security

- AnxHost only talks to the Ollama it finds on a computer. No request can send it to another address.
- Only the Owner can download, test, unload or delete models. Deleting one asks first.
- A server gets a graphics card only when you choose it. Other device access is still refused.
- Ollama has no sign-in of its own. The AI page warns you when other devices on your network can reach it.

## Known limitations

- AnxHost doesn't install, update or stop a normal Ollama installation. Get it from ollama.com and AnxHost finds it.
- Docker on Windows and macOS can't give Ollama a graphics card here. Use a normal Ollama installation there.
- Tested on real hardware with an AMD Radeon RX 9060 XT on Windows. NVIDIA cards, Ollama on Linux and graphics cards in Docker have not been tested on real hardware yet.
- The new server updates were tested with real downloads on Windows for most Minecraft types and one modpack. Vanilla, Velocity, Factorio, Hytale, CurseForge packs and updates on Linux have only been tested with stand-ins.
- Servers that run as a system service are checked for updates, but not changed.
- Other computers need Agent Build 221 before you can manage Ollama on them.
- See `docs/KNOWN_LIMITATIONS.md` for the full list.

## QA

- New regression checks update 13 kinds of server, a modpack and Hytale with stand-in downloads, break each step on purpose and confirm the server is unchanged, and run the whole update and rollback in the real app.
- New regression checks cover finding Ollama, downloads, model tests, permissions and graphics card choices, and the AI page in the real app with a real Agent and a stand-in Ollama. The theme check now also finds lighter grey panels.
