// ==UserScript==
// @name         Torn Store Sell Highlighter
// @namespace    https://xoke.org/
// @version      1.1
// @description  Highlights items worth selling to a store instead of at market value, with a button to tick them all (needs TornTools for market values)
// @author       Xoke
// @match        https://www.torn.com/bigalgunshop.php*
// @match        https://www.torn.com/shops.php*
// @run-at       document-end
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @homepageURL  https://github.com/Xoke/torn
// @downloadURL  https://raw.githubusercontent.com/Xoke/torn/main/TornStoreSellHighlighter.user.js
// @updateURL    https://raw.githubusercontent.com/Xoke/torn/main/TornStoreSellHighlighter.meta.js
// ==/UserScript==

// Note: Makes no requests. Market values are read from the page, where the
// TornTools extension adds them. The button only ticks boxes; you still press
// Torn's own "Sell items" button yourself.

(function () {
    'use strict';

    const TOLERANCE_STORAGE = 'tornStoreSellTolerance';
    const KEEP_STORAGE = 'tornStoreSellKeep'; // { itemId: item name }

    // "Close enough": how far below market value (in %) the store price may be.
    let tolerance = GM_getValue(TOLERANCE_STORAGE, 2);
    let keep = GM_getValue(KEEP_STORAGE, {});
    let barEl = null;
    let statusEl = null;
    let tickBtn = null;
    let updateTimer = null;

    GM_addStyle(`
        .sell-items-list > li.torn-ssh-sell { background: rgba(60, 180, 75, 0.28) !important; }
        .sell-items-list > li.torn-ssh-sell li.value { color: #4cd964 !important; font-weight: bold; }
        .sell-items-list > li.torn-ssh-bonus { background: rgba(230, 160, 0, 0.22) !important; }

        .sell-items-list > li.torn-ssh-kept { background: rgba(70, 130, 220, 0.22) !important; }

        .sell-items-list li.desc { position: relative; }
        .torn-ssh-lock {
            position: absolute;
            top: 50%;
            right: 3px;
            transform: translateY(-50%);
            padding: 2px 3px;
            background: none;
            border: none;
            cursor: pointer;
            font-size: 12px;
            line-height: 1;
            opacity: 0.35;
        }
        .torn-ssh-lock:hover, .torn-ssh-kept .torn-ssh-lock { opacity: 1; }

        #torn-ssh-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 6px 10px;
            margin-top: 10px;
            padding: 8px 10px;
            background: #1a1a1a;
            border: 1px solid #2a7a45;
            border-radius: 5px;
            color: #fff;
            font-family: Arial, sans-serif;
            font-size: 12px;
        }

        #torn-ssh-bar .torn-ssh-status { flex: 1 1 200px; line-height: 1.4; }

        #torn-ssh-bar input {
            width: 45px;
            background: #333;
            border: 1px solid #555;
            color: #fff;
            border-radius: 4px;
            padding: 3px 6px;
            font-size: 12px;
        }

        #torn-ssh-bar button {
            background: #2a6;
            border: 1px solid #3b7;
            color: #fff;
            cursor: pointer;
            border-radius: 4px;
            padding: 4px 10px;
            font-size: 12px;
            font-weight: bold;
        }

        #torn-ssh-bar button:disabled { opacity: 0.5; cursor: default; }
    `);

    function formatMoney(n) {
        return '$' + Math.round(Math.abs(n)).toLocaleString('en-US');
    }

    function formatDiff(n) {
        return (n < 0 ? '-' : '+') + formatMoney(n);
    }

    function readNumber(el) {
        const digits = (el ? el.textContent : '').replace(/[^\d]/g, '');
        return digits ? parseInt(digits, 10) : 0;
    }

    function getRows() {
        return Array.from(document.querySelectorAll('.sell-items-list > li[data-item]'));
    }

    function getCheckbox(row) {
        return row.querySelector('li.amount input[type="checkbox"]');
    }

    // Weapon/armour bonuses (Poison, Shock...) aren't reflected in market value.
    function hasBonus(row) {
        return Array.from(row.querySelectorAll('li.bonus i[class*="bonus-attachment-"]'))
            .some(function (i) { return !i.className.includes('blank-bonus'); });
    }

    function isKept(row) {
        return Object.prototype.hasOwnProperty.call(keep, row.dataset.item);
    }

    // Keeping applies to the item type, so it covers every copy you own.
    function toggleKeep(row) {
        const id = row.dataset.item;
        keep = GM_getValue(KEEP_STORAGE, {}); // Pick up changes from other tabs
        if (isKept(row)) {
            delete keep[id];
        } else {
            const nameEl = row.querySelector('.name');
            keep[id] = nameEl ? nameEl.textContent.trim() : id;
            getRows().forEach(function (other) {
                const box = getCheckbox(other);
                if (other.dataset.item === id && box && box.checked) box.click();
            });
        }
        GM_setValue(KEEP_STORAGE, keep);
        update();
    }

    function updateLock(row) {
        const desc = row.querySelector('li.desc');
        if (!desc) return;
        let lock = desc.querySelector('.torn-ssh-lock');
        if (!lock) {
            lock = document.createElement('button');
            lock.type = 'button';
            lock.className = 'torn-ssh-lock';
            lock.addEventListener('click', function (e) {
                e.preventDefault();
                e.stopPropagation();
                toggleKeep(row);
            });
            desc.appendChild(lock);
        }
        const kept = isKept(row);
        setText(lock, kept ? '🔒' : '🔓');
        lock.title = kept ? 'Keeping these: click to allow selling' : 'Keep these: never tick them to sell';
    }

    function evaluateRow(row) {
        if (isKept(row)) return { type: 'kept' };

        const market = readNumber(row.querySelector('.tt-market-value'));
        const store = readNumber(row.querySelector('li.value'));
        if (!market || !store) return { type: '' };

        const worthIt = store >= market * (1 - tolerance / 100);
        return {
            type: worthIt ? (hasBonus(row) ? 'bonus' : 'sell') : '',
            store: store,
            market: market,
            diff: store - market
        };
    }

    function describe(r, row) {
        if (r.type === 'kept') return 'On your keep list: not ticked by the button';
        let text = 'Store pays ' + formatMoney(r.store) + ', market value ' + formatMoney(r.market) +
            ' (' + formatDiff(r.diff) + ' each)';
        if (r.type === 'bonus') text += '. Has a bonus, so it may be worth far more: not ticked by the button';
        else if (!getCheckbox(row)) text += '. Stack: enter the amount yourself';
        return text;
    }

    // Ticks matching single items in the rows loaded so far. Stacks are left
    // alone so a click can't queue up thousands of grenades.
    function tickItems() {
        getRows().forEach(function (row) {
            const box = getCheckbox(row);
            if (box && !box.checked && evaluateRow(row).type === 'sell') box.click();
        });
        update();
    }

    // Setting identical text still counts as a DOM change, which would
    // re-trigger the observer forever.
    function setText(el, text) {
        if (el.textContent !== text) el.textContent = text;
    }

    function buildBar() {
        barEl = document.createElement('div');
        barEl.id = 'torn-ssh-bar';

        statusEl = document.createElement('span');
        statusEl.className = 'torn-ssh-status';

        const label = document.createElement('label');
        label.title = 'Also accept store prices up to this far below market value';
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = '100';
        input.step = 'any';
        input.value = tolerance;
        input.addEventListener('change', function () {
            const val = parseFloat(input.value);
            if (!(val >= 0 && val <= 100)) {
                input.value = tolerance;
                return;
            }
            tolerance = val;
            GM_setValue(TOLERANCE_STORAGE, tolerance);
            update();
        });
        label.append('Close enough: within ', input, ' %');

        tickBtn = document.createElement('button');
        tickBtn.type = 'button';
        tickBtn.addEventListener('click', tickItems);

        barEl.append(statusEl, label, tickBtn);
    }

    function update() {
        const list = document.querySelector('.sell-items-list');
        const wrap = list && list.closest('.sell-items-wrap');
        if (!wrap) return;

        if (!barEl) buildBar();
        if (barEl.nextElementSibling !== wrap) wrap.before(barEl);

        const rows = getRows();
        let items = 0;
        let stacks = 0;
        let total = 0;
        let diff = 0;
        rows.forEach(function (row) {
            const r = evaluateRow(row);
            row.classList.toggle('torn-ssh-sell', r.type === 'sell');
            row.classList.toggle('torn-ssh-bonus', r.type === 'bonus');
            row.classList.toggle('torn-ssh-kept', r.type === 'kept');
            updateLock(row);
            if (r.type) row.title = describe(r, row);
            else row.removeAttribute('title');

            if (r.type !== 'sell') return;
            if (getCheckbox(row)) {
                items++;
                total += r.store;
                diff += r.diff;
            } else {
                stacks++;
            }
        });

        setText(tickBtn, 'Tick ' + items + ' item' + (items === 1 ? '' : 's'));
        tickBtn.disabled = !items;

        if (rows.length && !list.querySelector('.tt-market-value')) {
            setText(statusEl, 'No market values on the page yet (they come from TornTools)');
            return;
        }
        let text = 'Worth selling here: ' + formatMoney(total) + ' (' + formatDiff(diff) + ' vs market value)';
        if (stacks) text += ', plus ' + stacks + ' stack' + (stacks === 1 ? '' : 's') + ' to enter yourself';
        const listed = parseInt(list.dataset.total, 10) || rows.length;
        if (rows.length < listed) text += '. ' + rows.length + ' of ' + listed + ' rows loaded';
        setText(statusEl, text);
    }

    function scheduleUpdate() {
        if (updateTimer) return;
        updateTimer = setTimeout(function () {
            updateTimer = null;
            update();
        }, 200);
    }

    // TornTools adds prices late, "Load more items" adds rows, and the list
    // changes after a sale.
    new MutationObserver(scheduleUpdate).observe(document.body, { childList: true, subtree: true });
    update();
})();
