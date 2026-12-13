let storageKey = `ledger`
let lateWindowDays = 5

let loadState = () => JSON.parse(localStorage.getItem(storageKey)) || {
	receipts: [],
	calibrations: {},
}

let state = loadState()

// A failed save is reported, as otherwise the change just seems to do nothing
let saveState = () => {
	try {
		localStorage.setItem(storageKey, JSON.stringify(state))
	} catch (error) {
		alert(`Couldn't save: ${error.name}. The browser's storage for this page may be full.`)
	}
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
	let headingButton = createButton(account, () => openBalance(account, transactions))
	headingButton.className = `heading`
	headingButton.append(createElement(`span`, `+ edit`, `action`))

	heading.append(headingButton)
	card.append(heading, createElement(`strong`, balance))

	return card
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
		if (value) list.append(createElement(`dt`, label), createElement(`dd`, value))
	}

	dialog.replaceChildren(
		createElement(`h2`, transaction.details),
		createElement(`strong`, formatMoney(transaction.amountCents)),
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

	return query.toLowerCase().split(/\s+/).every(word => text.includes(word))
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
}


let render = () => {
	let transactions = buildTransactions(state.receipts)
	let accounts = [...new Set(transactions.map(transaction => transaction.account))].sort()
	let counted = transactions.filter(transaction => !isInternal(transaction, accounts))
	let sum = isWanted => counted.filter(isWanted).reduce((total, transaction) => total + transaction.amountCents, 0)

	document.getElementById(`accounts`).replaceChildren(...accounts.map(account => renderAccount(account, transactions.filter(transaction => transaction.account === account))))
	document.getElementById(`totals`).textContent = transactions.length ? `All imports: ${formatMoney(sum(transaction => transaction.amountCents > 0))} in, ${formatMoney(-sum(transaction => transaction.amountCents < 0))} out` : `Import a CSV from your bank to start.`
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
	let transactions = buildTransactions(state.receipts)

	revealedRuns.clear()
	renderList(transactions, [...new Set(transactions.map(transaction => transaction.account))])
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
})


// A click on the dimmed area around the modal closes it
document.getElementById(`transaction-dialog`).addEventListener(`click`, event => {
	if (event.target === event.currentTarget) event.currentTarget.close()
})

render()
