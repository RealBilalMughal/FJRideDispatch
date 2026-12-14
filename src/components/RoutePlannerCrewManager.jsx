import { useMemo, useState } from 'react'
import { Search, Trash2, Users, X } from 'lucide-react'
import { matchCrewRoster } from '../lib/plannerCalc'
import './RoutePlannerCrewManager.css'

const crewKey = (crew) => crew.matched?.id
  ? `id:${crew.matched.id}`
  : `name:${String(crew.name || '').trim().toLowerCase()}`

export default function RoutePlannerCrewManager({ flights, roster, onDeleteCrew, onClose }) {
  const [search, setSearch] = useState('')
  const [designation, setDesignation] = useState('')
  const [selected, setSelected] = useState(new Set())
  const crew = useMemo(() => {
    const entries = new Map()
    flights.forEach((flight) => matchCrewRoster(flight.crew || [], roster).forEach((member) => {
      const key = crewKey(member)
      const entry = entries.get(key) || {
        key,
        name: member.matched?.name || member.name,
        designation: member.designation || member.matched?.designation || '',
        flights: [],
      }
      if (!entry.flights.includes(flight.flightNo)) entry.flights.push(flight.flightNo)
      entries.set(key, entry)
    }))
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [flights, roster])
  const designations = [...new Set(crew.map((member) => member.designation).filter(Boolean))].sort()
  const filtered = crew.filter((member) => member.name.toLowerCase().includes(search.trim().toLowerCase())
    && (!designation || member.designation === designation))
  const allSelected = filtered.length > 0 && filtered.every((member) => selected.has(member.key))
  const toggleAll = () => setSelected((previous) => {
    const next = new Set(previous)
    filtered.forEach((member) => allSelected ? next.delete(member.key) : next.add(member.key))
    return next
  })
  const toggle = (key) => setSelected((previous) => {
    const next = new Set(previous)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })

  const deleteOne = (key) => {
    onDeleteCrew([key])
    setSelected((previous) => { const next = new Set(previous); next.delete(key); return next })
  }

  return <div className="rpm-crew-overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <section className="rpm-crew-modal" role="dialog" aria-modal="true" aria-label="Crew manager">
      <header><div><Users size={16} /><b>Crew Members</b><small>{crew.length} in {flights.length} flights</small></div><button onClick={onClose} aria-label="Close"><X size={17} /></button></header>
      <div className="rpm-crew-toolbar">
        <label><Search size={14} /><input placeholder="Search by name…" value={search} onChange={(event) => { setSearch(event.target.value); setSelected(new Set()) }} /></label>
        {designations.length > 0 && <select value={designation} onChange={(event) => { setDesignation(event.target.value); setSelected(new Set()) }} aria-label="Filter by designation">
          <option value="">All designations</option>{designations.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>}
        <button onClick={toggleAll} disabled={!filtered.length}>{allSelected ? 'Deselect All' : 'Select All'}{filtered.length ? ` (${filtered.length})` : ''}</button>
      </div>
      <div className="rpm-crew-list">
        {filtered.length > 0 && <table><thead><tr><th><input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select or deselect all visible crew" /></th><th>#</th><th>Name</th><th>Desig.</th><th>Flights</th><th>Action</th></tr></thead>
          <tbody>{filtered.map((member, index) => <tr key={member.key} className={selected.has(member.key) ? 'is-selected' : ''} onClick={() => toggle(member.key)}>
            <td onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={selected.has(member.key)} onChange={() => toggle(member.key)} /></td>
            <td>{index + 1}</td><td>{member.name}</td><td>{member.designation || '—'}</td>
            <td title={member.flights.join(', ')}>{member.flights.slice(0, 3).join(', ')}{member.flights.length > 3 ? ` +${member.flights.length - 3}` : ''}</td>
            <td onClick={(event) => event.stopPropagation()}><button type="button" title={`Remove ${member.name} from current city flights`} onClick={() => deleteOne(member.key)}><Trash2 size={14} /></button></td>
          </tr>)}</tbody></table>}
        {!filtered.length && <p>No crew match this search.</p>}
      </div>
      <footer><span>{selected.size ? `${selected.size} selected` : 'Select crew members to remove them from current city flights.'}</span><button className="rpm-crew-delete" disabled={!selected.size} onClick={() => { onDeleteCrew([...selected]); setSelected(new Set()) }}><Trash2 size={14} /> Delete Selected{selected.size ? ` (${selected.size})` : ''}</button><button onClick={onClose}>Close</button></footer>
    </section>
  </div>
}
