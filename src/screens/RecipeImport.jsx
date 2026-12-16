import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext.jsx'
import { fetchRecipes, peso } from '../lib/recipes.js'
import { COLUMNS, downloadTemplate, importRecipes, readRecipeFile } from '../lib/recipeExcel.js'

// Import recipes from Excel — owner and staff (not guests). Read → preview →
// Import. Nothing is written until someone taps Import, and recipes that already exist are
// skipped, never changed (see lib/recipeExcel.js).

function sizeSummary(t) {
  const price = t.price == null ? 'no SRP' : peso(t.price)
  const cost = t.cost == null ? '' : `, costs ${peso(t.cost)}`
  return `${t.label} — ${price}${cost}`
}

export default function RecipeImport() {
  const navigate = useNavigate()
  const { role, currentUser } = useAuth()
  const fileRef = useRef(null)
  const [recipes, setRecipes] = useState(null)
  const [fileName, setFileName] = useState('')
  const [preview, setPreview] = useState(null)
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    fetchRecipes()
      .then((data) => active && setRecipes(data))
      .catch((e) => active && setError(e.message || 'Could not load recipes.'))
    return () => {
      active = false
    }
  }, [])

  if (role !== 'admin' && role !== 'staff') {
    return (
      <>
        <h2 className="title">Import recipes</h2>
        <div className="placeholder">Only the owner and staff can import recipes.</div>
      </>
    )
  }

  const reset = () => {
    setPreview(null)
    setResult(null)
    setFileName('')
    setError('')
    if (fileRef.current) fileRef.current.value = ''
  }

  const onFile = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    setError('')
    setResult(null)
    setPreview(null)
    setFileName(file.name)
    setReading(true)
    try {
      // Fresh list, so the "already exists" check is against right now.
      const current = await fetchRecipes()
      setRecipes(current)
      setPreview(await readRecipeFile(file, current))
    } catch (err) {
      setError(err.message || 'Could not read that file.')
    } finally {
      setReading(false)
    }
  }

  const onImport = async () => {
    setSaving(true)
    setError('')
    try {
      setResult(await importRecipes(preview.ready, currentUser.id))
      setPreview(null)
      setRecipes(await fetchRecipes())
    } catch (err) {
      setError(err.message || 'Could not import. Nothing was saved — try again.')
    } finally {
      setSaving(false)
    }
  }

  const onTemplate = async () => {
    setError('')
    try {
      await downloadTemplate()
    } catch (err) {
      setError(err.message || 'Could not make the template.')
    }
  }

  const ready = preview?.ready ?? []

  return (
    <>
      <div className="title-row">
        <h2 className="title">Import recipes</h2>
        <button className="mini-btn" onClick={() => navigate('/recipes')}>
          ← Recipes
        </button>
      </div>

      {error ? <div className="error" style={{ marginTop: 12 }}>{error}</div> : null}

      {result ? (
        <div className="card import-done">
          <div className="n">
            ✅ {result.added.length} {result.added.length === 1 ? 'recipe' : 'recipes'} added
          </div>
          {result.added.length ? (
            <div className="muted" style={{ marginTop: 4 }}>
              They are marked "not on menu". Open each one to check it.
            </div>
          ) : null}
          {result.nowSkipped.length ? (
            <div className="note">
              Skipped because someone added them while you were reviewing: {result.nowSkipped.join(', ')}.
            </div>
          ) : null}
          {result.added.map((r) => (
            <button key={r.id} className="row import-link" onClick={() => navigate(`/recipes/${r.id}`)}>
              <div className="info">
                <div className="n">{r.name}</div>
              </div>
              <span className="muted">Open ›</span>
            </button>
          ))}
          <div className="appr-actions">
            <button className="btn ghost" onClick={reset}>
              Import another file
            </button>
          </div>
        </div>
      ) : null}

      {!result ? (
        <>
          <div className="card">
            <div className="section-label" style={{ margin: 0 }}>1 · Start from the template</div>
            <div className="muted" style={{ marginTop: 6 }}>
              One row per ingredient: {COLUMNS.join(', ')}. The template has an example and
              instructions.
            </div>
            <button className="btn ghost" style={{ marginTop: 10 }} onClick={onTemplate}>
              ⬇️ Download template
            </button>
          </div>

          <div className="card">
            <div className="section-label" style={{ margin: 0 }}>2 · Choose your Excel file</div>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv"
              onChange={onFile}
              disabled={reading || saving || !recipes}
              style={{ marginTop: 10, width: '100%' }}
            />
            <div className="note">
              Recipes already in Kitchen are never changed — they are skipped and listed below.
              Nothing is saved until you tap Import.
            </div>
          </div>
        </>
      ) : null}

      {reading ? <div className="muted">Reading {fileName}…</div> : null}

      {preview ? (
        <>
          {preview.fileErrors.map((m) => (
            <div key={m} className="error" style={{ marginTop: 10 }}>
              {m}
            </div>
          ))}

          {preview.sheet ? (
            <div className="muted" style={{ marginTop: 10 }}>
              From sheet "{preview.sheet}": {ready.length} new · {preview.skipped.length} already in
              Kitchen · {preview.problems.length} need fixing
            </div>
          ) : null}

          {preview.problems.length ? (
            <>
              <div className="section-label" style={{ marginTop: 14 }}>
                ⚠️ Need fixing — not imported
              </div>
              <div className="card">
                {preview.problems.map((p) => (
                  <div key={p.name} className="import-item">
                    <div className="n">
                      {p.name} <span className="muted">(starts row {p.row})</span>
                    </div>
                    <ul className="import-msgs bad">
                      {p.errors.map((m, i) => (
                        <li key={i}>{m}</li>
                      ))}
                    </ul>
                  </div>
                ))}
                <div className="note">Fix these in the file and choose it again.</div>
              </div>
            </>
          ) : null}

          {ready.length ? (
            <>
              <div className="section-label" style={{ marginTop: 14 }}>
                ✨ New — will be added ({ready.length})
              </div>
              <div className="card">
                {ready.map((r) => (
                  <div key={r.key} className="import-item">
                    <div className="n">{r.name}</div>
                    <div className="m">
                      {r.row.category} · {r.row.cost_lines.length}{' '}
                      {r.row.cost_lines.length === 1 ? 'ingredient' : 'ingredients'}
                    </div>
                    {r.row.tiers.map((t) => (
                      <div key={t.label} className="m">
                        {sizeSummary(t)}
                      </div>
                    ))}
                    {r.warnings.length ? (
                      <ul className="import-msgs">
                        {r.warnings.map((m, i) => (
                          <li key={i}>{m}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {preview.skipped.length ? (
            <>
              <div className="section-label" style={{ marginTop: 14 }}>
                ⏭️ Already in Kitchen — not changed ({preview.skipped.length})
              </div>
              <div className="card">
                <div className="muted">
                  {preview.skipped.map((s) => s.existing).join(', ')}
                </div>
              </div>
            </>
          ) : null}

          {preview.sheet && !ready.length && !preview.problems.length && !preview.skipped.length ? (
            <div className="placeholder">No recipes found in that sheet.</div>
          ) : null}

          <div className="appr-actions">
            <button className="btn green" disabled={!ready.length || saving} onClick={onImport}>
              {saving
                ? 'Importing…'
                : `Import ${ready.length} ${ready.length === 1 ? 'recipe' : 'recipes'}`}
            </button>
            <button className="btn ghost" disabled={saving} onClick={reset}>
              Cancel
            </button>
          </div>
        </>
      ) : null}
    </>
  )
}
