# AnxHost Control Center v2.1 — Build 221

Build 221 brings AI models to your own computers. AnxHost finds the Ollama you already have, manages its models, and shows whether they really run on your graphics card. Your servers, computers, settings, backups, SSH profiles and paired phones carry over when you update.

**Before you update from Build 218 or older:** if this PC runs servers, stop them in My Servers first. The older version can't save them when Setup closes it. From Build 219, Setup asks them to save and stop for you.

## Added

- **AI page.** See Ollama on this PC and on your connected computers. Download, unload and delete models, see what is in memory, and see whether each loaded model runs on the GPU or the CPU. AnxHost shows what Ollama reports and never guesses from the name of your card.
- **Test a model.** One click asks a model for a short answer and shows where it ran and how fast. If a model is already in memory, AnxHost asks you first.
- **Ollama in Add Server**, for computers with Docker. On Linux you can give it an NVIDIA or AMD graphics card. It can be reached only from the computer it runs on.
- **Use in Assistant.** Choose an installed model for the AnxHost assistant without typing its name.

## Changed

- **Help under the Create Server fields** is easier to read.
- **Docker servers no longer ask for a storage folder.** The field was shown but never used.

## Fixed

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
- Other computers need Agent Build 221 before you can manage Ollama on them.
- See `docs/KNOWN_LIMITATIONS.md` for the full list.

## QA

- New regression checks cover finding Ollama, downloads, model tests, permissions and graphics card choices, and the AI page in the real app with a real Agent and a stand-in Ollama. The theme check now also finds lighter grey panels.
