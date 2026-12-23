-- Pandoc Lua filter for CVS Whitepaper PDF typography:
-- 1. Inserts soft break opportunities inside inline monospace spans so long
--    on-chain identifiers wrap cleanly inside narrow table columns.
-- 2. Auto-balances pipe-table column widths based on actual cell text lengths
--    so label/operation columns never get squished by 1-digit numeric columns.
-- 3. Attaches italic *Table N: ...* paragraphs cleanly beneath tables without
--    orphaning across page breaks.
-- 4. Rewrites figures/svg/*.svg -> figures/pdf/*.pdf for pure vector embedding.

local function escape_latex(s)
  local map = {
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
  return (s:gsub("[\\{}$&#%%_^~]", map))
end

function Code(el)
  if FORMAT ~= "latex" then
    return nil
  end
  local escaped = escape_latex(el.text)
  escaped = escaped:gsub("\\_", "\\_\\allowbreak{}")
  escaped = escaped:gsub("%-", "-\\allowbreak{}")
  escaped = escaped:gsub("%.", ".\\allowbreak{}")
  escaped = escaped:gsub("/", "/\\allowbreak{}")
  escaped = escaped:gsub("::", "::\\allowbreak{}")
  escaped = escaped:gsub("%(", "(\\allowbreak{}")
  escaped = escaped:gsub(",", ",\\allowbreak{}")
  return pandoc.RawInline("latex", "\\cvscode{" .. escaped .. "}")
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

-- Attach following *Table N: ...* caption paragraphs directly to their Table
-- as native Pandoc table captions so longtable NEVER orphans a caption!
function Blocks(blocks)
  if FORMAT ~= "latex" then
    return nil
  end
  local out = {}
  local i = 1
  while i <= #blocks do
    local blk = blocks[i]
    if blk.t == "Table" and i < #blocks and blocks[i + 1].t == "Para" then
      local nxt = blocks[i + 1]
      if #nxt.content == 1 and nxt.content[1].t == "Emph" then
        local txt = pandoc.utils.stringify(nxt.content[1])
        if txt:match("^Table %d+:") then
          -- Strip leading "Table N: " because LaTeX \caption adds "Table N:" automatically
          local stripped_inlines = {}
          local removed = false
          for _, inl in ipairs(nxt.content[1].content) do
            if not removed and inl.t == "Str" then
              if inl.text == "Table" then
                -- skip "Table"
              elseif inl.text:match("^%d+:$") then
                removed = true
              else
                table.insert(stripped_inlines, inl)
              end
            elseif not removed and inl.t == "Space" then
              -- skip space between "Table" and "N:"
            else
              if removed and #stripped_inlines == 0 and inl.t == "Space" then
                -- skip leading space after "N:"
              else
                table.insert(stripped_inlines, inl)
              end
            end
          end
          blk.caption = pandoc.Caption({pandoc.Plain(stripped_inlines)})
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

-- Execute Table width sizing BEFORE Code converts inlines into RawInline latex
-- so pandoc.utils.stringify(cell) measures code-heavy columns accurately.
return {
  { Table = Table },
  { Blocks = Blocks, Code = Code, Figure = Figure },
}
