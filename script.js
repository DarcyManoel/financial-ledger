let storageKey = `ledger`
let lateWindowDays = 5

let databaseName = `ledger`
let storeName = `data`
let stateRecord = `state`

let createEmptyState = () => ({
	receipts: [],
	calibrations: {},
	overrides: {},
})

let state = createEmptyState()
let database

// Stays false if loading fails, so an empty page can never overwrite saved data
let canSave = false


let openDatabase = () => new Promise((resolve, reject) => {
	let request = indexedDB.open(databaseName, 1)

	request.onupgradeneeded = () => request.result.createObjectStore(storeName)
	request.onsuccess = () => resolve(request.result)
	request.onerror = () => reject(request.error)
})


// Resolves once the transaction has finished, so a write is known to have landed
let runTransaction = (mode, run) => new Promise((resolve, reject) => {
	let transaction = database.transaction(storeName, mode)
	let request = run(transaction.objectStore(storeName))

	transaction.oncomplete = () => resolve(request.result)
	transaction.onabort = () => reject(transaction.error)
})


let writeState = () => runTransaction(`readwrite`, store => store.put(state, stateRecord))


// A failed save is reported, as otherwise the change just seems to do nothing
let reportSaveFailure = error => alert(`Couldn't save: ${error?.name || `storage is unavailable`}. Export a backup before closing this page.`)


let saveState = () => {
	if (!canSave) return reportSaveFailure()

	writeState().catch(reportSaveFailure)
}


// Data saved by earlier versions is moved across once, and only removed after the new copy is written
let loadState = async () => {
	database = await openDatabase()

	let stored = await runTransaction(`readonly`, store => store.get(stateRecord))

	if (stored) state = stored
	else {
		let legacy = localStorage.getItem(storageKey)

		if (legacy) {
			state = JSON.parse(legacy)
			await writeState()
		}
	}

	localStorage.removeItem(storageKey)
	canSave = true
}


// Handles quoted fields, doubled quotes and commas or line breaks inside quotes
let parseCsv = text => {
	let rows = [[]]
	let field = ``
	let quoted = false

	for (let index = 0; index < text.length; index++) {
		let character = text[index]

		if (quoted) {
			if (character !== `"`) field += character
			else if (text[index + 1] === `"`) field += text[++index]
			else quoted = false
		}
		else if (character === `"`) quoted = true
		else if (character === `,` || character === `\n`) {
			rows[rows.length - 1].push(field)
			field = ``
			if (character === `\n`) rows.push([])
		}
		else if (character !== `\r`) field += character
	}

	if (field) rows[rows.length - 1].push(field)

	return rows.filter(row => row.length > 1)
}


let parseDate = text => {
	let [day, month, year] = text.split(` `)
	let monthNumber = `JanFebMarAprMayJunJulAugSepOctNovDec`.indexOf(month) / 3 + 1

	return `${year}-${String(monthNumber).padStart(2, `0`)}-${day.padStart(2, `0`)}`
}


let readTransactions = text => {
	let [headers, ...rows] = parseCsv(text.replace(`\ufeff`, ``))
	let required = [`Transaction Date`, `Details`, `Account`, `Category`, `Debit`, `Credit`, `Original Description`]
	let missing = required.filter(name => !headers.includes(name))

	if (missing.length) throw new Error(`This file is missing these columns: ${missing.join(`, `)}`)

	return rows.map(row => {
		let read = name => row[headers.indexOf(name)] || ``

		return {
			date: parseDate(read(`Transaction Date`)),
			details: read(`Details`),
			account: read(`Account`),
			category: read(`Category`),
			subcategory: read(`Subcategory`),
			tags: read(`Tags`),
			notes: read(`Notes`),
			amountCents: Math.round((Math.abs(Number(read(`Credit`))) - Math.abs(Number(read(`Debit`)))) * 100),
			description: read(`Original Description`).trim(),
		}
	})
}


// The unified list is always rebuilt from the receipts, so removing one is safe. The nth identical row in one file matches the nth identical row in another
let buildTransactions = receipts => {
	let found = new Map()

	for (let receipt of receipts) {
		let counts = {}

		receipt.rows.forEach((row, position) => {
			let key = [row.date, row.account, row.amountCents, row.description.toLowerCase()].join(`|`)
			counts[key] = (counts[key] || 0) + 1
			let id = `${key}#${counts[key]}`
			let sources = found.get(id)?.sources || []

			found.set(id, {
				...row,
				id,
				position,
				sources: [...sources, receipt.fileName],
			})
		})
	}

	// Newest first, keeping the bank's own order within a day
	return [...found.values()].sort((first, second) => second.date.localeCompare(first.date) || first.position - second.position)
}


// Internal only when the other side is an account that appears in the imports, anything else is money gained or lost
let isInternal = (transaction, accounts) => {
	let otherAccount = transaction.details.match(/^(?:to|from) (.+?) - internal transfer/i)?.[1].toLowerCase()

	return accounts.some(account => account.toLowerCase() === otherAccount)
}


let shiftDate = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10)


// Remembers which transactions the entered balance already includes (the chosen one and everything listed below it)
let makeCalibration = (transactions, anchorId, amountCents) => {
	let anchorIndex = transactions.findIndex(transaction => transaction.id === anchorId)
	let included = transactions.slice(anchorIndex)

	return {
		amountCents,
		anchorDate: transactions[anchorIndex].date,
		earliestDate: transactions[transactions.length - 1].date,
		// Only recent ones can ever be mistaken for new, so older ids aren't stored
		includedIds: included.filter(transaction => transaction.date >= shiftDate(transactions[anchorIndex].date, -lateWindowDays)).map(transaction => transaction.id),
	}
}


// Adds anything not already included, allowing for items the bank posts a few days late, but never older history
let calculateBalance = (transactions, calibration) => {
	let included = new Set(calibration.includedIds)
	let lateLimit = shiftDate(calibration.anchorDate, -lateWindowDays)
	let startDate = lateLimit > calibration.earliestDate ? lateLimit : calibration.earliestDate

	return transactions
		.filter(transaction => !included.has(transaction.id) && transaction.date >= startDate)
		.reduce((total, transaction) => total + transaction.amountCents, calibration.amountCents)
}


let formatMoney = cents => (cents / 100).toLocaleString(`en-AU`, {
	style: `currency`,
	currency: `AUD`,
})


let rangeKey = `ledgerRange`
let yearDays = 365


// Works backwards from today's balance, keeping the balance at the end of each day with activity
let calculateHistory = (transactions, calibration) => {
	let balanceCents = calculateBalance(transactions, calibration)
	let points = []

	for (let transaction of transactions) {
		if (points[points.length - 1]?.date !== transaction.date) {
			points.push({
				date: transaction.date,
				balanceCents,
			})
		}

		balanceCents -= transaction.amountCents
	}

	points.reverse()

	// What the account held before its first transaction
	if (points.length) points[0].openingCents = balanceCents

	return points
}


// An account keeps its opening balance until its first transaction, so the total can start with the earliest account
let balanceOn = (points, date) => points.findLast(point => point.date <= date)?.balanceCents ?? points[0].openingCents


let combineHistories = histories => {
	if (!histories.length) return []

	let dates = [...new Set(histories.flatMap(points => points.map(point => point.date)))].sort()
	let combined = dates.map(date => ({
		date,
		balanceCents: histories.reduce((total, points) => total + balanceOn(points, date), 0),
	}))

	combined[0].openingCents = histories.reduce((total, points) => total + points[0].openingCents, 0)

	return combined
}


// Starts a later account on the same day as the total, flat at its opening balance
let extendHistory = (points, startDate) => points[0].date > startDate ? [{
	date: startDate,
	balanceCents: points[0].openingCents,
	openingCents: points[0].openingCents,
}, ...points] : points


// The balance carried into the last year becomes the first point of that view
let limitRange = (points, allTime) => {
	if (allTime || !points.length) return points

	let startDate = shiftDate(points[points.length - 1].date, -yearDays)
	let before = points.findLast(point => point.date < startDate)
	let recent = points.filter(point => point.date >= startDate)

	return before ? [{
		date: startDate,
		balanceCents: before.balanceCents,
	}, ...recent] : recent
}


// The days with a transaction matching the search, for one account or for all of them on the total
let findMatchDates = name => {
	// A tag under the pointer takes the place of the search until it moves away
	let query = hoveredTag ? `tag:${hoveredTag}` : document.getElementById(`search`).value?.trim()

	if (!query) return []

	let dates = buildTransactions(state.receipts)
		.filter(transaction => (name === `Total` || transaction.account === name) && matchesSearch(transaction, query))
		.map(transaction => transaction.date)

	return [...new Set(dates)]
}


// Follows the pointer, showing the balance held on the day under it
let addReadout = (graph, points) => {
	let marker = createElement(`div`, ``, `marker`)
	let readout = createElement(`div`, ``, `readout`)
	let first = Date.parse(points[0].date)
	let span = Date.parse(points[points.length - 1].date) - first

	let showReadout = event => {
		let bounds = graph.getBoundingClientRect()
		let fraction = Math.min(Math.max((event.clientX - bounds.left) / bounds.width, 0), 1)
		let date = shiftDate(points[0].date, Math.round(fraction * span / 86400000))
		let point = points.findLast(candidate => candidate.date <= date)
		let position = (Date.parse(date) - first) / span * 100

		marker.style.left = `${position}%`
		readout.style.left = `${position}%`

		// Slides the label across as the pointer moves, so it never leaves the graph
		readout.style.translate = `-${position}% 0`
		readout.textContent = `${formatDay(date)} \u00b7 ${formatMoney(point.balanceCents)}`
	}

	graph.addEventListener(`pointermove`, showReadout)
	graph.addEventListener(`pointerdown`, showReadout)
	graph.append(marker, readout)
}


// A stepped line, as a balance holds until the next transaction
let createGraph = (points, className, scaleValues, highlightDates = []) => {
	let graph = createElement(`div`, ``, className)

	if (points.length < 2) return graph

	let values = points.map(point => point.balanceCents)
	let lowest = Math.min(...scaleValues || values)
	let spread = Math.max(...scaleValues || values) - lowest || 1
	let first = Date.parse(points[0].date)
	let span = Date.parse(points[points.length - 1].date) - first
	let path = points.map((point, index) => {
		let x = ((Date.parse(point.date) - first) / span * 100).toFixed(2)
		let y = (38 - (point.balanceCents - lowest) / spread * 36).toFixed(2)

		return index ? `H${x}V${y}` : `M${x} ${y}`
	}).join(``)

	// Each matching day gets a yellow stripe up to the balance, then a faded one on to the top
	let stripes = [...highlightDates]
		.filter(date => date >= points[0].date && date <= points[points.length - 1].date)
		.map(date => {
			let point = points.findLast(candidate => candidate.date <= date)
			let x = ((Date.parse(date) - first) / span * 100).toFixed(2)
			let y = (38 - (point.balanceCents - lowest) / spread * 36).toFixed(2)

			return `<path class="match" d="M${x} 40V${y}"/>`
		})
		.join(``)

	graph.innerHTML = `<svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><path class="area" d="${path}V40H0Z"/>${stripes}<path class="line" d="${path}"/></svg>`

	// The part above the line is a plain element per day, so each can fade out over its own height
	for (let date of highlightDates) {
		if (date < points[0].date || date > points[points.length - 1].date) continue

		let point = points.findLast(candidate => candidate.date <= date)
		let fade = createElement(`div`, ``, `fade`)

		fade.style.left = `${(Date.parse(date) - first) / span * 100}%`
		fade.style.height = `${(38 - (point.balanceCents - lowest) / spread * 36) / 40 * 100}%`
		graph.append(fade)
	}

	// Dashed lines where the hovered figure starts and ends. An end on the graph's right edge needs no line
	hoveredBounds.forEach((date, index) => {
		let isEnd = index === 1

		if (date < points[0].date || date > points[points.length - 1].date || (isEnd && date === points[points.length - 1].date)) return

		let bound = createElement(`div`, ``, `bound`)
		bound.style.left = `${(Date.parse(date) - first) / span * 100}%`
		graph.append(bound)
	})

	addReadout(graph, points)

	return graph
}


// A panel graph, which opens the full history when clicked
let createOpeningGraph = (points, className, title, history) => {
	let graph = createGraph(points, className, undefined, findMatchDates(title))
	graph.addEventListener(`click`, () => openHistory(title, history))

	return graph
}


let isAllTime = () => localStorage.getItem(rangeKey) === `all`


// Every switch sets the same choice, so all graphs change together
let createRangeSwitch = () => {
	let group = createElement(`div`, ``, `filter`)

	for (let [value, label] of [[`year`, `Year`], [`all`, `All time`]]) {
		let selected = (value === `all`) === isAllTime()
		let option = createButton(label, () => {
			localStorage.setItem(rangeKey, value)
			render()
		})

		option.className = selected ? `option selected` : `option`
		group.append(option)
	}

	return group
}


let renderTotal = (accounts, transactions) => {
	let island = document.getElementById(`total`)
	let calibrated = accounts.filter(account => state.calibrations[account])
	let histories = calibrated.map(account => calculateHistory(transactions.filter(transaction => transaction.account === account), state.calibrations[account]))
	let points = limitRange(combineHistories(histories), isAllTime())
	let header = createElement(`div`, ``, `header`)
	let history = combineHistories(histories)

	island.hidden = !accounts.length
	header.append(createElement(`h2`, `Total`), createRangeSwitch())

	if (!points.length) return island.replaceChildren(header, createElement(`small`, `Set a balance to see the graph`))

	let values = points.map(point => point.balanceCents)
	let missing = accounts.filter(account => !calibrated.includes(account))
	let caption = createElement(`small`, `${formatDay(points[0].date)} to ${formatDay(points[points.length - 1].date)}, low ${formatMoney(Math.min(...values))}, high ${formatMoney(Math.max(...values))}${missing.length ? `. Not included: ${missing.join(`, `)}` : ``}`)

	island.replaceChildren(
		header,
		createElement(`strong`, formatMoney(values[values.length - 1])),
		createOpeningGraph(points, `graph`, `Total`, history),
		caption,
	)
}


let dayMs = 86400000
let periodKey = `ledgerPeriod`
let minimumBreakDays = 183
let minimumOutlierCount = 5
let aboutUsualShare = 0.05
let typicalGapMultiple = 4
let periodLengthDays = {
	day: 1,
	week: 7,
	month: 30.44,
	year: 365.25,
}
let monthNames = [`january`, `february`, `march`, `april`, `may`, `june`, `july`, `august`, `september`, `october`, `november`, `december`]
let zoomDurationMs = 500
let minimumViewDays = 7

let toDay = date => Date.parse(date) / dayMs


// The points inside the window, with the balance held at each edge added so the line fills it
let sliceHistory = (points, startDay, endDay) => {
	let startDate = shiftDate(`1970-01-01`, startDay)
	let endDate = shiftDate(`1970-01-01`, endDay)
	let balanceAt = date => (points.findLast(point => point.date <= date) || points[0]).balanceCents

	return [
		{
			date: startDate,
			balanceCents: balanceAt(startDate),
		},
		...points.filter(point => point.date > startDate && point.date < endDate),
		{
			date: endDate,
			balanceCents: balanceAt(endDate),
		},
	]
}


// Keeps the window inside the history and no narrower than a week
let clampView = (startDay, lengthDays, firstDay, lastDay) => {
	let length = Math.min(Math.max(lengthDays, minimumViewDays), lastDay - firstDay)
	let start = Math.min(Math.max(startDay, firstDay), lastDay - length)

	return {
		start,
		length,
	}
}


// A turning point added by hand, shared by every history graph
let openMarker = (marker, redraw) => {
	let dialog = document.getElementById(`marker-dialog`)
	let isNew = !marker.id
	let nameInput = createElement(`input`)
	let descriptionInput = createElement(`textarea`)
	let dateInput = createElement(`input`)
	let buttons = createElement(`div`, ``, `buttons`)

	let finish = markers => {
		state.markers = markers
		saveState()
		dialog.close()
		redraw()
	}

	let others = () => (state.markers || []).filter(other => other.id !== marker.id)

	nameInput.placeholder = `Name`
	nameInput.value = marker.name || ``
	descriptionInput.placeholder = `Description`
	descriptionInput.rows = 4
	descriptionInput.value = marker.description || ``
	dateInput.type = `date`
	dateInput.value = marker.date

	if (!isNew) {
		let deleteButton = createButton(`Delete`, () => {
			if (confirm(`Delete this marker?`)) finish(others())
		})

		deleteButton.className = `delete`
		buttons.append(deleteButton)
	}

	buttons.append(
		createButton(`Cancel`, () => dialog.close()),
		createButton(`Save`, () => {
			if (!nameInput.value.trim()) return nameInput.placeholder = `Give the marker a name`
			if (!dateInput.value) return dateInput.focus()

			finish([...others(), {
				id: marker.id || `${Date.now()}`,
				date: dateInput.value,
				name: nameInput.value.trim(),
				description: descriptionInput.value.trim(),
			}])
		}),
	)
	dialog.replaceChildren(createElement(`h2`, isNew ? `New marker` : `Marker`), nameInput, descriptionInput, dateInput, buttons)
	dialog.showModal()
}


let flagRowHeight = 26
let flagGap = 6


// Gives each name the highest row where it doesn't touch another. When rows run out, the ones nearest the cursor win
let arrangeFlags = (stage, cursorX) => {
	let flags = [...stage.querySelectorAll(`.flag`)]
	let rowCount = Math.max(Math.floor(stage.clientHeight / 2 / flagRowHeight), 1)

	let place = ordered => {
		let rows = []

		return ordered.map(flag => {
			let label = flag.firstChild
			let width = label.offsetWidth
			let share = Number(flag.dataset.share)
			let left = share * (stage.clientWidth - width)
			let row = 0

			while (row < rowCount && rows[row]?.some(taken => left < taken.right + flagGap && left + width > taken.left - flagGap)) row++

			if (row < rowCount) {
				rows[row] = [...rows[row] || [], {
					left,
					right: left + width,
				}]
			}

			return {
				flag,
				row,
				offset: left - share * stage.clientWidth,
			}
		})
	}

	let placed = place(flags)

	// Date order keeps everything still, so only reorder by the cursor when something can't fit
	if (cursorX !== undefined && placed.some(item => item.row === rowCount)) {
		let distance = flag => Math.abs(flag.dataset.share * stage.clientWidth - cursorX)

		placed = place([...flags].sort((first, second) => distance(first) - distance(second)))
	}

	for (let {flag, row, offset} of placed) {
		let faded = row === rowCount

		flag.classList.toggle(`faded`, faded)
		flag.style.setProperty(`--top`, `${(faded ? 0 : row) * flagRowHeight}px`)
		flag.firstChild.style.marginLeft = `${offset}px`
	}
}


let openHistory = (title, points) => {
	if (points.length < 2) return

	let dialog = document.getElementById(`history-dialog`)
	let stage = createElement(`div`, ``, `stage`)
	let range = createElement(`small`)
	let ticks = createElement(`div`, ``, `ticks`)
	let buttons = createElement(`div`, ``, `buttons`)
	let firstDay = toDay(points[0].date)
	let lastDay = toDay(points[points.length - 1].date)
	let header = createElement(`div`, ``, `header`)
	let switcher = createElement(`div`, ``, `filter`)
	let view
	let pointers = new Map()
	let target
	let frame

	// Dragging, scrolling or pinching takes over from a running transition
	let stopTransition = () => {
		cancelAnimationFrame(frame)
		target = undefined
	}

	let showView = (startDay, lengthDays) => {
		view = clampView(startDay, lengthDays, firstDay, lastDay)

		let visible = sliceHistory(points, Math.round(view.start), Math.round(view.start + view.length))
		let values = visible.map(point => point.balanceCents)

		range.textContent = `${formatDay(visible[0].date)} to ${formatDay(visible[visible.length - 1].date)}, low ${formatMoney(Math.min(...values))}, high ${formatMoney(Math.max(...values))}`
		let shownStart = toDay(visible[0].date)
		let shownDays = toDay(visible[visible.length - 1].date) - shownStart
		let flags = (state.markers || [])
			.filter(marker => toDay(marker.date) >= shownStart && toDay(marker.date) <= shownStart + shownDays)
			.map(marker => {
				let position = (toDay(marker.date) - shownStart) / shownDays * 100
				let flag = createElement(`div`, ``, `flag`)
				let label = createButton(marker.name, () => openMarker(marker, redraw))

				flag.style.left = `${position}%`
				flag.dataset.share = position / 100
				label.title = `${formatDay(marker.date)} ${marker.description}`
				flag.append(label)

				return flag
			})

		// Every account shares one height scale for the dates on screen, so switching doesn't rescale
		let scaleValues = series.flatMap(entry => sliceHistory(entry.points, Math.round(view.start), Math.round(view.start + view.length)).map(point => point.balanceCents))

		stage.replaceChildren(createGraph(visible, `graph`, scaleValues, findMatchDates(title)), ...flags)
		arrangeFlags(stage)
		ticks.replaceChildren(...[0, 1, 2, 3, 4].map(index => createElement(`small`, formatDay(shiftDate(`1970-01-01`, Math.round(view.start + view.length * index / 4))))))
	}

	let redraw = () => showView(view.start, view.length)

	// A press that hasn't travelled is a click, which adds a marker on that day
	let press

	// Zooms around a point, given as a fraction of the width, so what's under the pointer stays put
	let zoom = (factor, fraction) => {
		let length = Math.min(Math.max(view.length * factor, minimumViewDays), lastDay - firstDay)

		showView(view.start + (view.length - length) * fraction, length)
	}

	let getFraction = clientX => {
		let bounds = stage.getBoundingClientRect()

		return (clientX - bounds.left) / bounds.width
	}

	stage.addEventListener(`wheel`, event => {
		event.preventDefault()
		stopTransition()

		// Sideways scrolls through time, up and down zooms
		if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) showView(view.start + event.deltaX / stage.clientWidth * view.length, view.length)
		else zoom(Math.exp(event.deltaY * 0.004), getFraction(event.clientX))
	}, {
		passive: false,
	})

	stage.addEventListener(`pointerdown`, event => {
		// Markers handle their own clicks
		if (event.target.closest(`.flag`)) return

		stopTransition()
		press = pointers.size ? undefined : event.clientX
		stage.setPointerCapture(event.pointerId)
		pointers.set(event.pointerId, event.clientX)
	})

	// Held still while the cursor is on a name, so it can't move away as it's being clicked
	stage.addEventListener(`pointermove`, event => {
		if (!pointers.size && !event.target.closest(`.flag`)) arrangeFlags(stage, event.clientX - stage.getBoundingClientRect().left)
	})

	// One pointer drags, two pinch
	stage.addEventListener(`pointermove`, event => {
		if (!pointers.has(event.pointerId)) return

		let previous = [...pointers.values()]
		let moved = event.clientX - pointers.get(event.pointerId)
		pointers.set(event.pointerId, event.clientX)
		let current = [...pointers.values()]

		if (press !== undefined && Math.abs(event.clientX - press) > 5) press = undefined

		if (current.length === 1) return showView(view.start - moved / stage.clientWidth * view.length, view.length)

		let gap = Math.abs(current[0] - current[1])

		if (gap) zoom(Math.abs(previous[0] - previous[1]) / gap, getFraction((current[0] + current[1]) / 2))
	})

	stage.addEventListener(`pointerup`, event => {
		if (press === undefined || !pointers.has(event.pointerId)) return

		openMarker({
			date: shiftDate(`1970-01-01`, Math.round(view.start + view.length * Math.min(Math.max(getFraction(event.clientX), 0), 1))),
		}, redraw)
		press = undefined
	})

	for (let type of [`pointerup`, `pointercancel`]) {
		stage.addEventListener(type, event => pointers.delete(event.pointerId))
	}

	let glideTo = (startDay, lengthDays) => {
		let from = view
		let startTime = performance.now()

		cancelAnimationFrame(frame)
		target = clampView(startDay, lengthDays, firstDay, lastDay)

		let step = time => {
			let progress = Math.min(Math.max((time - startTime) / zoomDurationMs, 0), 1)
			let eased = progress * progress * (3 - 2 * progress)

			// Length changes by ratio, so zooming looks equally fast at every scale
			let length = from.length * (target.length / from.length) ** eased
			let share = target.length === from.length ? eased : (length - from.length) / (target.length - from.length)

			showView(from.start + (target.start - from.start) * share, length)

			if (progress < 1) frame = requestAnimationFrame(step)
			else target = undefined
		}

		frame = requestAnimationFrame(step)
	}

	// Repeated presses build on where the view is heading, not where it has got to
	let glideZoom = factor => {
		let goal = target || view
		let length = Math.min(Math.max(goal.length * factor, minimumViewDays), lastDay - firstDay)

		glideTo(goal.start + (goal.length - length) / 2, length)
	}

	// Every account with a balance set, plus the total
	let transactions = buildTransactions(state.receipts)
	let accounts = [...new Set(transactions.map(transaction => transaction.account))]
		.filter(account => state.calibrations[account])
		.sort()
		.map(account => ({
			name: account,
			points: calculateHistory(transactions.filter(transaction => transaction.account === account), state.calibrations[account]),
		}))
	let series = [
		{
			name: `Total`,
			points: combineHistories(accounts.map(account => account.points)),
		},
		...accounts,
	].filter(entry => entry.points.length > 1)

	if (series[0]?.name === `Total`) {
		let startDate = series[0].points[0].date

		series = series.map(entry => ({
			name: entry.name,
			points: extendHistory(entry.points, startDate),
		}))
	}

	// Switching keeps the same dates on screen, or stays on all time if that was showing
	let showSeries = entry => {
		let wasEverything = view && view.length >= lastDay - firstDay

		stopTransition()
		points = entry.points
		firstDay = toDay(points[0].date)
		lastDay = toDay(points[points.length - 1].date)
		title = entry.name

		switcher.replaceChildren(...series.map(other => {
			let option = createButton(other.name, () => showSeries(other))
			option.className = other.name === title ? `option selected` : `option`

			return option
		}))

		if (!view) return
		if (wasEverything) showView(firstDay, lastDay - firstDay)
		else showView(view.start, view.length)
	}

	showSeries({
		name: title,
		points,
	})
	header.append(createElement(`h2`, `Balance history`), switcher)

	buttons.append(
		createButton(`Zoom out`, () => glideZoom(2)),
		createButton(`Zoom in`, () => glideZoom(0.5)),
		createButton(`Year`, () => glideTo(lastDay - yearDays, yearDays)),
		createButton(`All time`, () => glideTo(firstDay, lastDay - firstDay)),
		createButton(`Close`, () => dialog.close()),
	)
	dialog.replaceChildren(header, range, stage, ticks, buttons)
	dialog.showModal()

	if (isAllTime()) showView(firstDay, lastDay - firstDay)
	else showView(lastDay - yearDays, yearDays)
}


let createElement = (tag, text = ``, className = ``) => {
	let element = document.createElement(tag)
	element.textContent = text
	element.className = className

	return element
}


let createButton = (text, handleClick) => {
	let button = createElement(`button`, text)
	button.addEventListener(`click`, handleClick)

	return button
}


let showMessage = text => document.getElementById(`message`).textContent = text

let commit = () => {
	saveState()
	render()
}


let calibrateAccount = (account, transactions, anchorId, entered) => {
	let amountCents = Math.round(Number(entered.replace(/[$,\s]/g, ``)) * 100)

	if (!entered.trim() || Number.isNaN(amountCents)) return showMessage(`Enter the balance as a number, such as 1234.56`)

	let previous = state.calibrations[account]
	let calibration = makeCalibration(transactions, anchorId, amountCents)

	// Compare both at the same point in time by asking what the old calibration says about everything up to the new anchor
	if (previous) {
		let upToAnchor = transactions.slice(transactions.findIndex(transaction => transaction.id === anchorId))
		let difference = amountCents - calculateBalance(upToAnchor, previous)
		showMessage(difference ? `${account}: your balance differs from the calculated one by ${formatMoney(difference)}` : `${account}: matches the calculated balance`)
	}

	state.calibrations[account] = calibration
	commit()
}


let openBalance = (account, transactions) => {
	let dialog = document.getElementById(`balance-dialog`)
	let amountInput = createElement(`input`)
	let select = createElement(`select`)
	let buttons = createElement(`div`, ``, `buttons`)

	amountInput.placeholder = `Balance, e.g. 1234.56`
	amountInput.inputMode = `decimal`

	for (let transaction of transactions) {
		let option = createElement(`option`, `${transaction.date} ${transaction.details.slice(0, 30)} ${formatMoney(transaction.amountCents)}`)
		option.value = transaction.id
		select.append(option)
	}

	buttons.append(
		createButton(`Cancel`, () => dialog.close()),
		createButton(`Save`, () => {
			let entered = amountInput.value.replace(/[$,\s]/g, ``)

			// The modal stays open until the amount reads as a number
			if (!entered || Number.isNaN(Number(entered))) {
				amountInput.value = ``
				amountInput.placeholder = `Enter a number, e.g. 1234.56`

				return
			}

			dialog.close()
			calibrateAccount(account, transactions, select.value, entered)
		}),
	)
	dialog.replaceChildren(
		createElement(`h2`, `${account} balance`),
		amountInput,
		createElement(`p`, `Latest transaction this balance includes`),
		select,
		buttons,
	)
	dialog.showModal()
}


let renderAccount = (account, transactions) => {
	let calibration = state.calibrations[account]
	let card = createElement(`article`)
	let balance = calibration ? formatMoney(calculateBalance(transactions, calibration)) : `Not set`
	let heading = createElement(`h2`)
	let headingButton = createElement(`button`, account)
	headingButton.className = `heading`
	headingButton.append(createElement(`span`, `+ edit`, `action`))

	heading.append(headingButton)
	let summary = createElement(`div`)
	summary.append(heading, createElement(`strong`, balance))

	// The label and balance both open the editor, and clicks on the label button arrive here too
	summary.addEventListener(`click`, () => {
		if (document.body.classList.contains(`editing`)) openBalance(account, transactions)
	})
	card.append(summary)

	if (calibration) {
		let trend = createElement(`div`, ``, `trend`)
		trend.append(createRangeSwitch(), createOpeningGraph(limitRange(calculateHistory(transactions, calibration), isAllTime()), `sparkline`, account, calculateHistory(transactions, calibration)))
		card.append(trend)
	}

	return card
}


// Spaces become hyphens so a tag is always a single search word
let getTags = transaction => (transaction.tags || ``)
	.split(`,`)
	.map(tag => tag.trim().toLowerCase().replace(/\s+/g, `-`))
	.filter(Boolean)


// Where the latest run of activity begins. Only a gap that is both long and unusual for these matches ends a run
let findRunStart = dates => {
	let days = [...new Set(dates)].sort()
	let gaps = days.slice(1).map((date, index) => toDay(date) - toDay(days[index]))
	let typicalGap = [...gaps].sort((first, second) => first - second)[Math.floor((gaps.length - 1) / 2)]
	let breakIndex = gaps.findLastIndex(gap => gap > minimumBreakDays && gap >= typicalGap * typicalGapMultiple)

	return days[breakIndex + 1]
}


// Spending far above the rest: past the usual outlier line and at least double the upper quartile. Needs enough to judge
let findLargePurchases = counted => {
	let outgoing = counted.filter(transaction => transaction.amountCents < 0)
	let amounts = outgoing.map(transaction => -transaction.amountCents).sort((first, second) => first - second)

	if (amounts.length < minimumOutlierCount) return new Set()

	let quartile = share => {
		let position = (amounts.length - 1) * share
		let lower = amounts[Math.floor(position)]

		return lower + (amounts[Math.ceil(position)] - lower) * (position % 1)
	}

	let upper = quartile(0.75)
	let limit = upper + (upper - quartile(0.25)) * 1.5

	return new Set(outgoing.filter(transaction => -transaction.amountCents > limit && -transaction.amountCents >= upper * 2).map(transaction => transaction.id))
}


let summariseSelection = (selected, transactions, accounts) => {
	let counted = selected.filter(transaction => !isInternal(transaction, accounts))
	let totalCents = counted.reduce((total, transaction) => total + transaction.amountCents, 0)

	// Counted from the first match to the latest thing imported, so quiet stretches since it started count too
	let latestDate = transactions.map(transaction => transaction.date).sort().pop()

	let large = findLargePurchases(counted)
	let addUp = list => list.reduce((total, transaction) => total + transaction.amountCents, 0)

	// Left-out purchases don't set the start date either, so each choice finds its own
	let measure = (list, findStart) => {
		let sinceDate = findStart(list.map(transaction => transaction.date))

		return {
			sinceDate,
			spanDays: sinceDate ? toDay(latestDate) - toDay(sinceDate) + 1 : 1,
			periodTotalCents: addUp(list.filter(transaction => transaction.date >= sinceDate)),
		}
	}

	let measureBoth = findStart => {
		let usual = measure(counted.filter(transaction => !large.has(transaction.id)), findStart)
		let full = measure(counted, findStart)

		return {
			...usual,
			full,
			largePurchases: counted.filter(transaction => large.has(transaction.id) && transaction.date >= full.sinceDate),
		}
	}

	let everything = measureBoth(dates => [...dates].sort()[0])
	let recent = measureBoth(findRunStart)

	return {
		count: counted.length,
		totalCents,
		averageCents: counted.length ? Math.round(totalCents / counted.length) : 0,
		...recent,
		everything: recent.sinceDate === everything.sinceDate && recent.full.sinceDate === everything.full.sinceDate ? undefined : everything,
	}
}


// A history shorter than the chosen period counts as one whole period
let calculatePerPeriod = (totalCents, spanDays, periodDays) => Math.round(totalCents / Math.max(spanDays / periodDays, 1))


let formatSigned = cents => `${cents > 0 ? `+` : cents < 0 ? `-` : ``}${formatMoney(Math.abs(cents))}`


let summariseTag = (tag, transactions, accounts) => summariseSelection(transactions.filter(transaction => getTags(transaction).includes(tag)), transactions, accounts)


// Shared by tags and searches. Only a tag offers to search for itself
let openSummary = (title, summary, tag) => {
	let dialog = document.getElementById(`tag-dialog`)
	let list = createElement(`dl`)
	let buttons = createElement(`div`, ``, `buttons`)
	let periodSelect = createElement(`select`)
	let periodValue = createElement(`dd`)
	let periodLabel = createElement(`dt`)

	for (let period of Object.keys(periodLengthDays)) {
		let option = createElement(`option`, `Per ${period}`)
		option.value = period
		periodSelect.append(option)
	}

	let sinceLine = createElement(`small`)
	let includeEarlier = false
	let largeLine = createElement(`small`, ``, `switch`)
	let includeLarge = false
	let largeList = createElement(`ul`, ``, `left-out`)

	let showPeriod = () => {
		let measured = includeEarlier ? summary.everything : summary

		let shown = includeLarge ? measured.full : measured

		periodValue.textContent = formatSigned(calculatePerPeriod(shown.periodTotalCents, shown.spanDays, periodLengthDays[periodSelect.value]))

		if (!measured.sinceDate) return

		let count = measured.largePurchases.length

		largeLine.hidden = !count
		largeLine.textContent = `${count} unusually large ${count === 1 ? `purchase` : `purchases`} ${includeLarge ? `included` : `left out`}`
		largeList.hidden = !count
		largeList.replaceChildren(...measured.largePurchases.map(transaction => {
			let item = createElement(`li`)
			item.append(
				createElement(`span`, `${formatDay(transaction.date)}, ${transaction.details}`),
				createElement(`span`, formatSigned(transaction.amountCents)),
			)

			return item
		}))

		let note = summary.everything ? (includeEarlier ? `, all matches included` : `, earlier matches left out`) : ``
		sinceLine.textContent = `since ${formatDay(shown.sinceDate)}${note}`
	}

	periodSelect.value = getPeriod()
	periodSelect.addEventListener(`change`, () => {
		localStorage.setItem(periodKey, periodSelect.value)
		showPeriod()
		render()
	})
	showPeriod()
	periodLabel.append(periodSelect)

	list.append(
		createElement(`dt`, `Transactions`),
		createElement(`dd`, `${summary.count}`),
		createElement(`dt`, `Total`),
		createElement(`dd`, formatSigned(summary.totalCents)),
		createElement(`dt`, `Average transfer`),
		createElement(`dd`, formatSigned(summary.averageCents)),
		periodLabel,
		periodValue,
	)

	// The grey line is only clickable when a break means there is something to switch
	if (summary.everything) {
		sinceLine.className = `switch`
		sinceLine.tabIndex = 0

		let switchRange = () => {
			includeEarlier = !includeEarlier
			showPeriod()
		}

		sinceLine.addEventListener(`click`, switchRange)
		sinceLine.addEventListener(`keydown`, event => {
			if (event.key === `Enter`) switchRange()
		})
	}

	if (summary.sinceDate) list.append(sinceLine)

	let switchLarge = () => {
		includeLarge = !includeLarge
		showPeriod()
	}

	largeLine.tabIndex = 0
	largeLine.addEventListener(`click`, switchLarge)
	largeLine.addEventListener(`keydown`, event => {
		if (event.key === `Enter`) switchLarge()
	})

	if (summary.sinceDate) list.append(largeLine, largeList)

	buttons.append(createButton(`Close`, () => dialog.close()))

	if (tag) {
		buttons.append(createButton(`Search this tag`, () => {
			dialog.close()
			document.getElementById(`transaction-dialog`).close()
			document.getElementById(`search`).value = `tag:${tag}`
			revealedRuns.clear()
			render()
		}))
	}

	dialog.replaceChildren(createElement(`h2`, title), list, buttons)
	dialog.showModal()
}


let openTag = tag => {
	let transactions = buildTransactions(state.receipts)

	openSummary(tag, summariseTag(tag, transactions, [...new Set(transactions.map(transaction => transaction.account))]), tag)
}


let openSearchSummary = () => {
	let transactions = buildTransactions(state.receipts)
	let query = document.getElementById(`search`).value.trim()

	if (!transactions.length) return

	let matched = transactions.filter(transaction => !query || matchesSearch(transaction, query))

	openSummary(query || `All imports`, summariseSelection(matched, transactions, [...new Set(transactions.map(transaction => transaction.account))]))
}


// One period choice, shared by the ranking and the pop-ups
let getPeriod = () => periodLengthDays[localStorage.getItem(periodKey)] ? localStorage.getItem(periodKey) : `month`


// Every tag that costs money, dearest first
let rankSpending = (transactions, accounts, periodDays) => {
	let tags = [...new Set(transactions.flatMap(getTags))]
	let entries = tags.map(tag => ({
		name: tag,
		tag,
		summary: summariseTag(tag, transactions, accounts),
	}))

	return entries
		.map(entry => ({
			...entry,
			periodCents: entry.summary.count ? calculatePerPeriod(entry.summary.periodTotalCents, entry.summary.spanDays, periodDays) : 0,
		}))
		.filter(entry => entry.periodCents < 0)
		.sort((first, second) => first.periodCents - second.periodCents)
}


let hoveredTag = ``
let hoveredBounds = []


// Only the graphs are redrawn, so the row under the pointer stays where it is
let highlightTag = (tag, bounds = []) => {
	if (tag === hoveredTag) return

	hoveredTag = tag
	hoveredBounds = bounds

	let transactions = buildTransactions(state.receipts)
	let accounts = [...new Set(transactions.map(transaction => transaction.account))].sort()

	document.getElementById(`accounts`).replaceChildren(...accounts.map(account => renderAccount(account, transactions.filter(transaction => transaction.account === account))))
	renderTotal(accounts, transactions)
}


let renderSpending = (transactions, accounts) => {
	let period = getPeriod()
	let ranked = rankSpending(transactions, accounts, periodLengthDays[period])
	let editing = document.body.classList.contains(`editing`)
	let insignificant = state.insignificant || []

	// Edit mode lists every tag so it can be starred, view mode only the significant ones
	let entries = editing ? ranked : ranked.filter(entry => !insignificant.includes(entry.tag))
	let largestCents = entries[0]?.periodCents

	document.getElementById(`spending`).hidden = !ranked.length
	document.getElementById(`period-switch`).replaceChildren(...Object.keys(periodLengthDays).map(name => {
		let option = createButton(name, () => {
			localStorage.setItem(periodKey, name)
			render()
		})
		option.className = name === period ? `option selected` : `option`

		return option
	}))
	document.getElementById(`tag-ranking`).replaceChildren(...entries.map(entry => {
		let item = createElement(`li`)
		let button = createButton(``, () => {
			highlightTag(``)
			openTag(entry.tag)
		})

		// Touch has no hover, and a tap would leave the stripes behind
		button.addEventListener(`pointerenter`, event => {
			if (event.pointerType === `mouse`) highlightTag(entry.tag, [entry.summary.sinceDate, transactions.map(transaction => transaction.date).sort().pop()])
		})
		button.addEventListener(`pointerleave`, () => highlightTag(``))
		let bar = createElement(`i`, ``, `share`)

		button.className = `row rank`
		button.title = `since ${formatDay(entry.summary.sinceDate)}`
		bar.style.width = `${entry.periodCents / largestCents * 100}%`
		button.append(bar, createElement(`span`, entry.name), createElement(`span`, formatSigned(entry.periodCents)))
		if (editing) {
			let significant = !insignificant.includes(entry.tag)
			let star = createButton(`\u2605`, () => {
				state.insignificant = significant ? [...insignificant, entry.tag] : insignificant.filter(tag => tag !== entry.tag)
				commit()
			})

			star.className = significant ? `star significant` : `star`
			star.title = significant ? `Significant` : `Not significant`
			star.setAttribute(`aria-pressed`, significant)
			item.append(star)
		}

		item.append(button)

		return item
	}))
}


// How a transaction sits against the middle amount for one tag, in the same direction and the current run only
let compareWithUsual = (transaction, tag, transactions, accounts) => {
	let alike = transactions.filter(other => getTags(other).includes(tag) && !isInternal(other, accounts) && Math.sign(other.amountCents) === Math.sign(transaction.amountCents))
	let runStart = findRunStart(alike.map(other => other.date))
	let amounts = alike
		.filter(other => other.date >= runStart)
		.map(other => Math.abs(other.amountCents))
		.sort((first, second) => first - second)

	if (amounts.length < minimumOutlierCount) return

	let middle = (amounts.length - 1) / 2
	let usualCents = Math.round((amounts[Math.floor(middle)] + amounts[Math.ceil(middle)]) / 2)

	if (!usualCents) return

	let differenceCents = Math.abs(transaction.amountCents) - usualCents
	let share = differenceCents / usualCents
	let aboutUsual = Math.abs(share) <= aboutUsualShare

	// Spending more is bad and receiving more is good
	let good = transaction.amountCents > 0 ? differenceCents > 0 : differenceCents < 0

	return {
		text: aboutUsual ? `About your usual ${tag} (usually ${formatMoney(usualCents)})` : `${formatMoney(Math.abs(differenceCents))} (${Math.round(Math.abs(share) * 100)}%) ${differenceCents > 0 ? `above` : `below`} your usual ${tag} (usually ${formatMoney(usualCents)})`,
		tone: aboutUsual ? `` : good ? `good` : `bad`,
	}
}


// One line for each starred tag with enough history to have a usual amount
let createComparisons = transaction => {
	let transactions = buildTransactions(state.receipts)
	let accounts = [...new Set(transactions.map(other => other.account))]

	if (isInternal(transaction, accounts)) return []

	return getTags(transaction)
		.filter(tag => !(state.insignificant || []).includes(tag))
		.map(tag => compareWithUsual(transaction, tag, transactions, accounts))
		.filter(Boolean)
		.map(comparison => createElement(`p`, comparison.text, `comparison ${comparison.tone}`))
}


let openTransaction = (transaction, internal) => {
	let dialog = document.getElementById(`transaction-dialog`)
	let list = createElement(`dl`)
	let fields = {
		Date: transaction.date,
		Account: transaction.account,
		Category: [transaction.category, transaction.subcategory].filter(Boolean).join(`, `),
		Tags: transaction.tags,
		Notes: transaction.notes,
		[`Bank description`]: transaction.description,
		Transfer: internal ? `Between your accounts, not counted in totals` : ``,
		[`Found in`]: transaction.sources.join(`\n`),
	}

	for (let [label, value] of Object.entries(fields)) {
		if (!value) continue

		let detail = createElement(`dd`, label === `Tags` ? `` : value)

		if (label === `Tags`) {
			detail.className = `tags`
			detail.append(...getTags(transaction).map(tag => {
				let pill = createButton(tag, () => openTag(tag))
				pill.className = `pill-tag`

				return pill
			}))
		}

		list.append(createElement(`dt`, label), detail)
	}

	dialog.replaceChildren(
		createElement(`h2`, transaction.details),
		createElement(`strong`, formatMoney(transaction.amountCents)),
		...createComparisons(transaction),
		list,
		createButton(`Close`, () => dialog.close()),
	)
	dialog.showModal()
}


let renderTransaction = (transaction, accounts) => {
	let internal = isInternal(transaction, accounts)
	let item = createElement(`li`)
	let button = createButton(``, () => openTransaction(transaction, internal))
	button.className = internal ? `row internal` : `row`

	let kind = internal ? `internal` : transaction.amountCents > 0 ? `incoming` : `outgoing`
	let arrows = {
		internal: `\u21c4`,
		incoming: `\u2193`,
		outgoing: `\u2191`,
	}

	button.append(
		createElement(`i`, arrows[kind], `badge ${kind}`),
		createElement(`span`, transaction.details, `name`),
		createElement(`span`, formatMoney(transaction.amountCents), transaction.amountCents > 0 ? `amount incoming` : `amount`),
		createElement(`small`, `${transaction.date}, ${transaction.account}${internal ? `, internal` : ``}`),
	)
	item.append(button)

	return item
}


let formatDay = date => new Date(date).toLocaleDateString(`en-AU`, {
	day: `numeric`,
	month: `short`,
	year: `numeric`,
})


let openReceipt = receipt => {
	let dialog = document.getElementById(`balance-dialog`)
	let nameInput = createElement(`input`)
	let buttons = createElement(`div`, ``, `buttons`)
	let dates = receipt.rows.map(row => row.date).sort()
	let deleteButton = createButton(`Delete`, () => {
		if (!confirm(`Delete the import ${receipt.fileName}?`)) return

		state.receipts = state.receipts.filter(other => other !== receipt)
		dialog.close()
		commit()
	})

	deleteButton.className = `delete`
	nameInput.value = receipt.label || receipt.fileName

	buttons.append(
		deleteButton,
		createButton(`Cancel`, () => dialog.close()),
		createButton(`Save`, () => {
			// Kept apart from the file name, which identifies the import when merging backups
			receipt.label = nameInput.value.trim()
			dialog.close()
			commit()
		}),
	)
	dialog.replaceChildren(
		createElement(`h2`, `Import`),
		nameInput,
		createElement(`p`, `${receipt.fileName}, ${receipt.rows.length} transactions, ${formatDay(dates[0])} to ${formatDay(dates[dates.length - 1])}`),
		buttons,
	)
	dialog.showModal()
}


let renderReceipt = receipt => {
	let item = createElement(`li`, ``, `event`)
	let content = createButton(``, () => openReceipt(receipt))
	let when = createElement(`small`, formatDay(receipt.importedAt))

	content.className = `content`
	when.append(createElement(`span`, `edit`, `edit`))
	content.append(
		when,
		createElement(`span`, receipt.label || receipt.fileName),
	)
	item.append(content)

	return item
}


// Every word typed must appear somewhere in the transaction
let matchesSearch = (transaction, query) => {
	let text = [
		transaction.date,
		transaction.details,
		transaction.account,
		transaction.category,
		transaction.subcategory,
		transaction.tags,
		transaction.notes,
		transaction.description,
		(transaction.amountCents / 100).toFixed(2),
	].join(` `).toLowerCase()

	// A word such as tag:fuel matches that exact tag, not any text containing it
	// Month names and years look at the date only, so they don't match receipt numbers or shop names
	return query.toLowerCase().split(/\s+/).every(word => {
		if (word.startsWith(`tag:`)) return getTags(transaction).includes(word.slice(4))

		let month = monthNames.findIndex(name => word === name || word === name.slice(0, 3))

		if (month >= 0) return Number(transaction.date.slice(5, 7)) === month + 1
		if (/^20\d\d$/.test(word)) return transaction.date.startsWith(word)

		return text.includes(word)
	})
}


// Money in and out for whatever the search matches, leaving out moves between your own accounts
let describeTotals = (transactions, accounts, query) => {
	if (!transactions.length) return `Import a CSV from your bank to start.`

	let matched = transactions.filter(transaction => !query || matchesSearch(transaction, query))
	let counted = matched.filter(transaction => !isInternal(transaction, accounts))
	let sum = isWanted => counted.filter(isWanted).reduce((total, transaction) => total + transaction.amountCents, 0)
	let label = query ? `${matched.length} ${matched.length === 1 ? `match` : `matches`}` : `All imports`

	return `${label}: ${formatMoney(sum(transaction => transaction.amountCents > 0))} in, ${formatMoney(0 - sum(transaction => transaction.amountCents < 0))} out`
}


// Which runs of hidden transactions are open, remembered by the first id in each run
let revealedRuns = new Set()


// Neighbouring transactions that don't match collapse into one toggle, which shows and rehides them
let renderList = (transactions, accounts) => {
	let query = document.getElementById(`search`).value?.trim() || ``
	let items = []
	let run = []

	let closeRun = () => {
		if (!run.length) return

		let hidden = run
		let key = hidden[0].id
		let revealed = revealedRuns.has(key)
		let toggle = createButton(revealed ? `\u22ef hide ${hidden.length}` : `\u22ef`, () => {
			if (revealed) revealedRuns.delete(key)
			else revealedRuns.add(key)

			renderList(transactions, accounts)
		})
		let item = createElement(`li`)

		toggle.className = `row gap`
		toggle.title = `${hidden.length} hidden`
		item.append(toggle)
		items.push(item)

		if (revealed) items.push(...hidden.map(transaction => renderTransaction(transaction, accounts)))

		run = []
	}

	for (let transaction of transactions) {
		if (query && !matchesSearch(transaction, query)) {
			run.push(transaction)
			continue
		}

		closeRun()
		items.push(renderTransaction(transaction, accounts))
	}

	closeRun()
	document.getElementById(`transactions`).replaceChildren(...items)
	document.getElementById(`totals`).textContent = describeTotals(transactions, accounts, query)
}


let render = () => {
	let transactions = buildTransactions(state.receipts)
	let accounts = [...new Set(transactions.map(transaction => transaction.account))].sort()
	document.getElementById(`accounts`).replaceChildren(...accounts.map(account => renderAccount(account, transactions.filter(transaction => transaction.account === account))))
	renderTotal(accounts, transactions)
	renderSpending(transactions, accounts)
	renderList(transactions, accounts)
	document.getElementById(`receipts`).replaceChildren(...[...state.receipts].reverse().map(renderReceipt))
}


let importText = (text, fileName) => {
	let rows = readTransactions(text)

	if (!rows.length) return showMessage(`That file has no transactions`)

	let before = buildTransactions(state.receipts)
	let dates = rows.map(row => row.date).sort()
	let hasGap = before.length && (dates[0] > before[0].date || dates[dates.length - 1] < before[before.length - 1].date)

	state.receipts.push({
		fileName,
		importedAt: new Date().toISOString(),
		rows,
	})

	let added = buildTransactions(state.receipts).length - before.length
	commit()
	showMessage(`${added} new, ${rows.length - added} already imported.${hasGap ? ` Warning: this file doesn't overlap your earlier imports, so some transactions may be missing.` : ``}`)
}


let handleFile = (inputId, useText) => document.getElementById(inputId).addEventListener(`change`, async event => {
	let file = event.target.files[0]
	event.target.value = ``

	if (!file) return

	try {
		useText(await file.text(), file.name)
	}
	catch (error) {
		showMessage(error.message)
	}
})


handleFile(`add-input`, importText)

let exportedKey = `ledgerExported`
let importMode = `merge`


// Merging keeps every import and balance already here, and adds only what is missing
let restoreBackup = (text, mode) => {
	let restored = JSON.parse(text)

	if (!Array.isArray(restored.receipts)) throw new Error(`That file isn't a Ledger backup`)

	if (mode === `replace`) state = restored
	else {
		let identify = receipt => `${receipt.importedAt}|${receipt.fileName}`
		let present = new Set(state.receipts.map(identify))

		state.receipts.push(...restored.receipts.filter(receipt => !present.has(identify(receipt))))
		let markerIds = new Set((state.markers || []).map(marker => marker.id))
		state.markers = [...state.markers || [], ...(restored.markers || []).filter(marker => !markerIds.has(marker.id))]
		state.insignificant = [...new Set([...state.insignificant || [], ...restored.insignificant || []])]
		state.calibrations = {
			...restored.calibrations,
			...state.calibrations,
		}
	}

	commit()
	showMessage(mode === `replace` ? `Backup restored` : `Backup merged`)
}


let showExportNote = () => {
	let exported = localStorage.getItem(exportedKey)

	document.getElementById(`export-note`).textContent = exported ? `Last export: ${new Date(exported).toLocaleString(`en-AU`)}` : `Never exported`
}


let exportData = () => {
	let link = document.createElement(`a`)
	link.href = URL.createObjectURL(new Blob([JSON.stringify(state)], { type: `application/json` }))
	link.download = `ledger-backup-${new Date().toISOString().slice(0, 10)}.json`
	link.click()

	localStorage.setItem(exportedKey, new Date().toISOString())
	showExportNote()
}


let handleClick = (elementId, run) => document.getElementById(elementId).addEventListener(`click`, run)

let importDialog = () => document.getElementById(`import-dialog`)

let chooseBackup = mode => {
	importMode = mode
	importDialog().close()
	document.getElementById(`backup-input`).click()
}


handleFile(`backup-input`, text => restoreBackup(text, importMode))
handleClick(`add-button`, () => document.getElementById(`add-input`).click())
handleClick(`import-button`, () => importDialog().showModal())
handleClick(`cancel-button`, () => importDialog().close())
handleClick(`export-first-button`, exportData)
handleClick(`merge-button`, () => chooseBackup(`merge`))
handleClick(`replace-button`, () => chooseBackup(`replace`))
handleClick(`export-button`, exportData)
showExportNote()

document.getElementById(`search`).addEventListener(`input`, () => {
	revealedRuns.clear()
	render()
})


// The system theme is used until one is chosen with the button
let themeKey = `ledgerTheme`
let applyTheme = theme => {
	document.documentElement.dataset.theme = theme
	document.getElementById(`theme-label`).textContent = theme === `dark` ? `Light Mode` : `Dark Mode`
}

applyTheme(document.documentElement.dataset.theme || `light`)

document.getElementById(`theme-button`).addEventListener(`click`, () => {
	let theme = document.documentElement.dataset.theme === `dark` ? `light` : `dark`

	localStorage.setItem(themeKey, theme)
	applyTheme(theme)
})


document.getElementById(`balance-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})


// Edit mode stays on across reloads until it is turned off with the button
let editingKey = `ledgerEditing`

let applyEditing = editing => {
	document.body.classList.toggle(`editing`, editing)
	document.getElementById(`edit-button`).setAttribute(`aria-pressed`, editing)
	document.getElementById(`edit-label`).textContent = editing ? `Editing` : `Edit`
}


applyEditing(localStorage.getItem(editingKey) === `true`)

document.getElementById(`edit-button`).addEventListener(`click`, () => {
	let editing = !document.body.classList.contains(`editing`)

	localStorage.setItem(editingKey, editing)
	applyEditing(editing)
	render()
})


document.getElementById(`history-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})


document.getElementById(`marker-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})


document.getElementById(`tag-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})


document.getElementById(`totals`).addEventListener(`click`, openSearchSummary)


// A click on the dimmed area around the modal closes it
document.getElementById(`transaction-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})

// The page ignores clicks for the moment it takes to read the database
let start = async () => {
	document.body.inert = true

	try {
		await loadState()

		// Asks the browser not to clear this data when space runs low
		navigator.storage?.persist?.()
	}
	catch (error) {
		showMessage(`Couldn't open your saved data (${error.name}). Nothing will be saved until a reload works.`)
	}

	document.body.inert = false
	render()
}


start()