-- Pandoc Lua filter for CVS Whitepaper PDF typography:
-- 1. Inserts soft break opportunities inside inline monospace spans so long
--    on-chain identifiers wrap cleanly inside narrow table columns, without
--    splitting numeric thousands separators (e.g. 5,000) or short file
--    extensions (e.g. schema.json, AUDIT_HANDOFF.md).
-- 2. Auto-balances pipe-table column widths based on actual cell text lengths
--    so label/operation columns never get squished by 1-digit numeric columns.
-- 3. Attaches italic *Table N: ...* and *Figure N: ...* paragraphs cleanly to
--    their preceding Table / Figure blocks so LaTeX renders a single crisp
--    numbered caption without orphans or duplicate captions.
-- 4. Rewrites figures/svg/*.svg -> figures/pdf/*.pdf for pure vector embedding.

local LATEX_ESCAPE = {
  ["\\"] = "\\textbackslash{}",
  ["{"]  = "\\{",
  ["}"]  = "\\}",
  ["$"]  = "\\$",
  ["&"]  = "\\&",
  ["#"]  = "\\#",
  ["%"]  = "\\%",
  ["_"]  = "\\_",
  ["^"]  = "\\textasciicircum{}",
  ["~"]  = "\\textasciitilde{}",
}

function Code(el)
  if FORMAT ~= "latex" then
    return nil
  end
  local s = el.text
  local n = #s
  local out = {}
  for i = 1, n do
    local ch = s:sub(i, i)
    table.insert(out, LATEX_ESCAPE[ch] or ch)
    if i < n then
      if ch == "_" or ch == "-" or ch == "/" or ch == "(" then
        table.insert(out, "\\allowbreak{}")
      elseif ch == ":" and i >= 2 and s:sub(i - 1, i) == "::" then
        table.insert(out, "\\allowbreak{}")
      elseif ch == "," then
        local prev = i > 1 and s:sub(i - 1, i - 1) or ""
        local nxt = s:sub(i + 1, i + 1)
        -- Keep numeric thousands separators intact (e.g., 5,000 or 100,500,000)
        if not (prev:match("%d") and nxt:match("%d")) then
          table.insert(out, "\\allowbreak{}")
        end
      elseif ch == "." then
        local rest = s:sub(i + 1)
        -- Keep decimals/versions (1.084208, v1.1.22) and short file extensions (.md, .json, .yaml, .cddl) intact
        local is_digit = rest:match("^%d") ~= nil
        local is_short_ext = rest:match("^[%a%d][%a%d]?[%a%d]?[%a%d]?[%a%d]?$") ~= nil
          or rest:match("^[%a%d][%a%d]?[%a%d]?[%a%d]?[%a%d]?[^%w_]") ~= nil
        if not is_digit and not is_short_ext then
          table.insert(out, "\\allowbreak{}")
        end
      end
    end
  end
  return pandoc.RawInline("latex", "\\cvscode{" .. table.concat(out) .. "}")
end

-- Auto-size table columns proportionally to content length (compact numeric cols)
function Table(tbl)
  if FORMAT ~= "latex" then
    return nil
  end
  local ncols = #tbl.colspecs
  if ncols < 2 then
    return nil
  end

  local scores = {}
  for j = 1, ncols do scores[j] = 4 end

  local function scan_rows(rows, weight)
    for _, row in ipairs(rows) do
      for j, cell in ipairs(row.cells) do
        if j <= ncols then
          local txt = pandoc.utils.stringify(cell)
          local len = #txt
          if len > 0 then
            local align = tbl.colspecs[j][1]
            local col_w = (align == "AlignRight") and 0.72 or 1.0
            local s = (math.min(len, 95) ^ 0.85) * weight * col_w
            if s > scores[j] then scores[j] = s end
          end
        end
      end
    end
  end

  if tbl.head and tbl.head.rows then
    scan_rows(tbl.head.rows, 0.92)
  end
  for _, body in ipairs(tbl.bodies) do
    local filtered = {}
    for _, row in ipairs(body.body) do
      local non_empty = 0
      for _, cell in ipairs(row.cells) do
        if #pandoc.utils.stringify(cell) > 0 then non_empty = non_empty + 1 end
      end
      if non_empty >= 2 then table.insert(filtered, row) end
    end
    scan_rows(filtered, 1.0)
  end

  local total = 0
  for j = 1, ncols do total = total + scores[j] end
  local min_w = math.min(0.075, 0.60 / ncols)
  local widths = {}
  local wsum = 0
  for j = 1, ncols do
    local w = math.max(min_w, scores[j] / total)
    widths[j] = w
    wsum = wsum + w
  end
  for j = 1, ncols do
    tbl.colspecs[j][2] = widths[j] / wsum
  end
  return tbl
end

-- Helper: extract caption inlines from a trailing italic *Table N: ...* or *Figure N: ...* paragraph,
-- stripping the leading "Table N: " / "Figure N: " prefix because LaTeX \caption adds it automatically.
local function extract_caption_inlines(para_blk, kind)
  if para_blk.t ~= "Para" then
    return nil
  end
  if #para_blk.content ~= 1 or para_blk.content[1].t ~= "Emph" then
    return nil
  end
  local txt = pandoc.utils.stringify(para_blk.content[1])
  if not txt:match("^" .. kind .. " %d+:") then
    return nil
  end
  local stripped_inlines = {}
  local removed = false
  for _, inl in ipairs(para_blk.content[1].content) do
    if not removed and inl.t == "Str" then
      if inl.text == kind then
        -- skip "Table" / "Figure"
      elseif inl.text:match("^%d+:$") then
        removed = true
      else
        table.insert(stripped_inlines, inl)
      end
    elseif not removed and inl.t == "Space" then
      -- skip space between kind and "N:"
    else
      if removed and #stripped_inlines == 0 and inl.t == "Space" then
        -- skip leading space after "N:"
      else
        table.insert(stripped_inlines, inl)
      end
    end
  end
  return stripped_inlines
end

-- Attach following *Table N: ...* and *Figure N: ...* caption paragraphs directly
-- to their Table / Figure blocks so LaTeX renders ONE crisp numbered caption
-- without orphans or duplicate captions (while GitHub Markdown still shows the italic line).
function Blocks(blocks)
  if FORMAT ~= "latex" then
    return nil
  end
  local out = {}
  local i = 1
  while i <= #blocks do
    local blk = blocks[i]
    if (blk.t == "Table" or blk.t == "Figure") and i < #blocks then
      local cap_inlines = extract_caption_inlines(blocks[i + 1], blk.t)
      if cap_inlines then
        blk.caption = pandoc.Caption({pandoc.Plain(cap_inlines)})
        table.insert(out, blk)
        i = i + 2
      else
        table.insert(out, blk)
        i = i + 1
      end
    else
      table.insert(out, blk)
      i = i + 1
    end
  end
  return out
end

function Figure(el)
  if FORMAT ~= "latex" then
    return nil
  end
  local img = nil
  pandoc.walk_block(el, {
    Image = function(im)
      if not img then img = im end
    end
  })
  if not img then
    return nil
  end
  local cap_inlines = {}
  if el.caption and el.caption.long and #el.caption.long > 0 then
    for _, blk in ipairs(el.caption.long) do
      if blk.t == "Plain" or blk.t == "Para" then
        for _, inl in ipairs(blk.content) do
          table.insert(cap_inlines, inl)
        end
      end
    end
  end
  local cap_tex = pandoc.write(pandoc.Pandoc({pandoc.Plain(cap_inlines)}), "latex"):gsub("%s+$", "")
  local src = img.src:gsub("^figures/svg/(.+)%.svg$", "figures/pdf/%1.pdf")
  return pandoc.RawBlock(
    "latex",
    "\\begin{figure}[htbp]\n"
      .. "\\centering\n"
      .. "\\includegraphics[width=\\textwidth,height=0.52\\textheight,keepaspectratio]{" .. src .. "}\n"
      .. "\\caption{" .. cap_tex .. "}\n"
      .. "\\end{figure}"
  )
end

-- Pass 1: Size Table columns BEFORE Code converts inlines, and attach trailing
--         *Table N:* / *Figure N:* captions BEFORE Figure converts to RawBlock.
-- Pass 2: Format inline Code spans and emit LaTeX figure environments.
return {
  { Table = Table, Blocks = Blocks },
  { Code = Code, Figure = Figure },
}
