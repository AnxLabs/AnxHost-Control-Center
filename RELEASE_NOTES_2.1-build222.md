# AnxHost Control Center v2.1 — Build 222

Build 222 helps you pick an AI model that suits your computer, makes failed downloads easier to understand, protects your backups when a world is empty, keeps the Agent running on a busy PC, and fixes three problems with computers you reach over Tailscale. Your servers, computers, settings, backups, SSH profiles and paired phones carry over when you update.

**Before you update from Build 218 or older:** if this PC runs servers, stop them in My Servers first. The older version can't save them when Setup closes it. From Build 219, Setup asks them to save and stop for you.

## Added

- **Find a model** on the AI page. Choose from 20 suggested models for chat, coding, pictures, or small and fast computers. Each one shows its download size and license.
- **See whether it fits before you download.** AnxHost estimates whether a model fits your graphics card, runs partly on the slower CPU, or is too big. It also tells you when a model needs a newer Ollama.
- **Saved by you.** Keep your own list of models from ollama.com or Hugging Face, with a note for each.

## Fixed

- **Changing a computer's address** now saves the new address. Before, AnxHost kept using the old one.
- **Find Tailscale route** now uses the computer's Tailscale address. Before, it could pick a name that the Agent refused.
- **A computer that was once reached as "This PC"** is no longer treated as this PC after it moves to another address, so it no longer shows this PC's service controls.
- **A failed model download** now tells you why, for example that the computer can't reach the download server. Before, a long web address or a general message hid the reason. Other computers need Agent Build 222 for this.
- **A World only backup of an empty world** is now refused, and it never counts toward the backups AnxHost keeps. Before, it was saved as a good backup and could push out older real ones. The Backups list marks the empty ones you already have. Other computers need Agent Build 222 to be protected.
- **The Agent on Windows no longer slows down behind other programs.** Windows ran it, and the servers it started, below normal priority. On a busy PC it could stop answering for more than a minute.
- **The Agent on Windows starts again by itself after a crash**, usually within 15 seconds. It stays stopped when you stop it, and AnxHost stops trying after 5 crashes in 10 minutes. It also no longer starts a graphics helper that it never needed and that could end it.
- **The result of Test** on the AI page now appears right under the model you tested. Before, it was below the whole list, often off the screen.
- **The number next to Models** no longer adds up a total size. Models can share files, so the total was too high. Each model still shows its own size.

## Security

- Only the Owner can download models or change the saved list.
- The suggested models come with AnxHost. Downloads still come only from ollama.com and Hugging Face, through your own Ollama.

## Known limitations

- Whether a model fits is an estimate. Long conversations need more memory. Use Test after the download to see where it really runs.
- The suggested list changes only with an AnxHost update. AnxHost doesn't search ollama.com.
- A model you saved shows "Unknown" until it is downloaded.
- Other computers need Agent Build 221 or newer before you can manage Ollama on them.
- See `docs/KNOWN_LIMITATIONS.md` for the full list.

## QA

- New regression checks cover the suggested models, the estimate, the saved list and the AI page in the real app with a real Agent and a stand-in Ollama. The sizes and versions were compared with Ollama's own registry.
- Each fix has a check that fails on the old code.
