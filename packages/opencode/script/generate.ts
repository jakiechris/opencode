import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

// Custom deployments provide their own provider/baseURL/key/model config, so the
// full models.dev catalog is unnecessary weight in the binary and a network dependency
// during builds. Embed an empty catalog unless a snapshot is explicitly supplied.
export const modelsData = process.env.MODELS_DEV_API_JSON
  ? await Bun.file(process.env.MODELS_DEV_API_JSON).text()
  : "{}"
console.log(process.env.MODELS_DEV_API_JSON ? "Loaded models.dev snapshot" : "Using empty models.dev snapshot")
